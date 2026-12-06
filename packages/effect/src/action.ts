import { Effect, Schema } from "effect";
import {
  handler,
  type AnyHandled,
  type Handled,
  type Yielded,
} from "./handler";
import {
  BrickError,
  STANDARD_ERRORS,
  ValidationError,
  normalizeFailures,
  type StandardErrorCode,
  type ValidationIssue,
} from "./errors";
import { actionMeta } from "./action-meta";
import { defaultLogger, type BaseContext, type CallContext } from "./context";
import type { DatabaseHandle } from "./db";
import type { KeyValueStorage } from "./storage";
import { auditStage, type AuditOptions } from "./audit";
import { formDecoder } from "./file-schema";
import { scopeFiles } from "./file-storage";
import { rateLimitStage, type RateLimits } from "./rate-limit";
import { omittingUndefined } from "./omit-undefined";
import { sensitiveStage, type Reveal } from "./sensitive";
import { traceAction } from "./telemetry";
import { issuesOf } from "./validation-issues";

/** The HTTP methods an action can use. */
export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
/** One of the methods in `HTTP_METHODS`. */
export type HttpMethod = (typeof HTTP_METHODS)[number];

/** A schema that needs no services to decode or encode. */
export type AnySchema = Schema.ConstraintCodec<any, any>;

/** A declared error code: its default message and HTTP status. */
export interface ErrorDefinition {
  readonly message: string;
  /** The HTTP status (default 400). */
  readonly status?: number;
}
/** The `errors` of an action: a definition per code. */
export type ErrorDefinitions = { readonly [code: string]: ErrorDefinition };

/** One function per error code, standard ones included. `yield* error.NOT_FOUND()` fails the call with that code. */
export type ErrorHelpers<TErrors extends ErrorDefinitions> = {
  readonly [K in StandardErrorCode | Extract<keyof TErrors, string>]: (
    message?: string,
    details?: unknown,
  ) => Effect.Effect<never, BrickError>;
};

type InputOf<S> = S extends AnySchema ? S["Type"] : undefined;
type ResultOf<S, A> = S extends AnySchema ? S["Type"] : A;
/** Where `authorize` is declared, `execute` can rely on `ctx.user`. */
type Narrow<TCtx> = TCtx extends { user: infer U }
  ? Omit<TCtx, "user"> & { user: NonNullable<U> }
  : TCtx;

/** What `execute` and `authorize` receive. */
export interface ActionParams<TInput, TCtx, TErrors extends ErrorDefinitions> {
  readonly input: InputOf<TInput>;
  readonly ctx: TCtx;
  readonly error: ErrorHelpers<TErrors>;
}

/** The `ctx` of an action defined outside a service (`defineAction`, `defineTool`), until a service takes it. */
export type ActionContext = BaseContext & { user: any; [key: string]: any };

/** The declaration of an action, but for what it does with the call. */
export interface ActionConfigBase<
  TInput extends AnySchema | undefined,
  TOutput extends AnySchema | undefined,
  TErrors extends ErrorDefinitions,
> {
  readonly name: string;
  readonly description?: string;
  /** POST unless set. GET and DELETE read their input from the query string. */
  readonly method?: HttpMethod;
  /** Relative to the service's route: `/documents/:name`. Path parameters are strings: decode them with `Schema.NumberFromString` and the like. */
  readonly path?: string;
  readonly tags?: readonly string[];
  /** The events the action emits, for the architecture and the dashboard. It documents; it does not check what `execute` records. */
  readonly emits?: readonly string[];
  /** Decoded from the call: the JSON body, the query string, or the value `run` is given. */
  readonly input?: TInput;
  /** The result is checked against it, and encoded for the response. */
  readonly output?: TOutput;
  /** Error codes of its own, which `error.CODE()` raises and OpenAPI lists. */
  readonly errors?: TErrors;
  /**
   * Rejects keys the `input` schema does not declare (the default); `false` drops them instead.
   * `true` checks the root object only, as core does with `additionalProperties: false` on the root:
   * extra keys inside nested objects are still dropped. `"deep"` checks every object.
   */
  readonly strict?: boolean | "deep";
  /** Runs on the raw input before it is decoded. Returns the issues that reject it. */
  readonly checkInput?: (
    input: unknown,
  ) => ReadonlyArray<ValidationIssue> | undefined;
  /** Only the dashboard may call it: through its `/app/*` proxy, which signs the caller. Anyone else gets `UNAUTHORIZED` (401). `ctx.dashboard` is then set. */
  readonly dashboard?: boolean;
}

/** An action that anyone may call. */
export interface ActionConfig<
  TInput extends AnySchema | undefined,
  TOutput extends AnySchema | undefined,
  TErrors extends ErrorDefinitions,
  TCtx,
  A,
  E,
  R,
  G extends Yielded = never,
> extends ActionConfigBase<TInput, TOutput, TErrors> {
  readonly authorize?: undefined;
  /** An Effect, or a generator that yields them: Brick runs it as `Effect.fn("<service>.<action>")`. */
  readonly execute: (
    params: ActionParams<TInput, TCtx, TErrors>,
  ) => Handled<ResultOf<TOutput, A>, E, R, G>;
}

/**
 * An action with an `authorize` step. It returns `false` to refuse the call:
 * `UNAUTHORIZED` (401) with no `ctx.user`, `FORBIDDEN` (403) with one. Where it
 * is given, `execute` can rely on `ctx.user`.
 */
export interface AuthorizedActionConfig<
  TInput extends AnySchema | undefined,
  TOutput extends AnySchema | undefined,
  TErrors extends ErrorDefinitions,
  TCtx,
  A,
  E,
  R,
  RA,
  G extends Yielded = never,
  GA extends Yielded = never,
> extends ActionConfigBase<TInput, TOutput, TErrors> {
  readonly authorize: (
    params: ActionParams<TInput, TCtx, TErrors>,
  ) => Handled<boolean, any, RA, GA>;
  readonly execute: (
    params: ActionParams<TInput, Narrow<TCtx>, TErrors>,
  ) => Handled<ResultOf<TOutput, A>, E, R, G>;
}

/** What a plugin adds to the checks of the actions it registers. */
export interface PluginActionChecks {
  /** Checked instead of `output` at run time, while `output` stays the published contract (OpenAPI, client types). */
  readonly runtimeOutput?: AnySchema;
  /** Runs before the input is decoded, in-process and over HTTP. The issues it returns reject the input with a 400. */
  readonly checkInput?: (
    input: unknown,
  ) => ReadonlyArray<ValidationIssue> | undefined;
}

/** The declaration of any action, as the pipeline sees it. */
export type AnyActionConfig = ActionConfigBase<any, any, any> &
  PluginActionChecks & {
    readonly authorize?: (params: any) => AnyHandled<boolean>;
    readonly execute: (params: any) => AnyHandled<any>;
    /** At most `max` calls per `windowMs`, per key. */
    readonly rateLimit?: RateLimits | undefined;
    /** Whether a call may see the output's `Sensitive` fields. */
    readonly reveal?: Reveal<any> | undefined;
    /** What the audit row says, or `false` for none. */
    readonly audit?: false | AuditOptions | undefined;
  };

/** How the input of a call arrived: as a JSON body, as a query string, or as a multipart form. In-process calls have none. */
export type Wire = "json" | "query" | "form";

/** What `action.execute` takes: the input, and the context the caller carries. */
export interface ExecuteParams<TInput> {
  readonly input?: InputOf<TInput>;
  readonly ctx?: CallContext;
  /** Set by the HTTP server: `input` is raw JSON or query data, and the result is the JSON body. */
  readonly wire?: Wire;
}

type RunArgs<TInput> = TInput extends AnySchema
  ? [input: TInput["Type"], ctx?: CallContext]
  : [input?: undefined, ctx?: CallContext];

/** A declared action: serve it with `brick`, or call it with `run`. */
export interface Action<
  TInput extends AnySchema | undefined,
  TOutput extends AnySchema | undefined,
  TErrors extends ErrorDefinitions,
  A,
  R,
> {
  readonly name: string;
  readonly serviceName: string;
  readonly config: ActionConfigBase<TInput, TOutput, TErrors> &
    Pick<AnyActionConfig, "authorize" | "execute" | "rateLimit">;
  /**
   * Run the whole call in-process, as over HTTP: resolve the context, check the
   * input, authorize, execute, check the output. Fails with a `BrickError` or a
   * `ValidationError`; anything else that goes wrong is logged and becomes a 500.
   */
  run(
    ...args: RunArgs<TInput>
  ): Effect.Effect<ResultOf<TOutput, A>, BrickError | ValidationError, R>;
  execute(
    params: ExecuteParams<TInput>,
  ): Effect.Effect<ResultOf<TOutput, A>, BrickError | ValidationError, R>;
  /** Set on a webhook, for the server and OpenAPI. */
  readonly webhook?: {
    readonly maxBodyBytes: number;
    readonly replay: false | { readonly ttlMs: number };
  };
  /** Set on a webhook: answers a delivery, given the request. The result may be a `Response`. */
  readonly deliver?: (
    request: Request,
    ctx: CallContext,
  ) => Effect.Effect<unknown, BrickError | ValidationError, R>;
}

/** Any action, whatever its schemas. */
export type AnyAction = Action<any, any, any, any, any>;

/** The error helpers of an action: the standard codes, then its own. */
export function errorHelpers<TErrors extends ErrorDefinitions>(
  errors?: TErrors,
): ErrorHelpers<TErrors> {
  const helpers: Record<string, unknown> = {};
  for (const [code, definition] of Object.entries({
    ...STANDARD_ERRORS,
    ...errors,
  }) as [string, ErrorDefinition][])
    helpers[code] = (message?: string, details?: unknown) =>
      Effect.fail(
        new BrickError({
          code,
          message: message || definition.message,
          status: definition.status || 400,
          details,
        }),
      );
  return helpers as ErrorHelpers<TErrors>;
}

/** The error for input (400) or output (500) that fails its schema. */
export function invalid(
  action: string,
  stage: "input" | "output",
  errors: ReadonlyArray<ValidationIssue>,
): ValidationError {
  return new ValidationError({
    message: `Validation failed for action '${action}' ${stage}`,
    status: stage === "output" ? 500 : 400,
    errors,
  });
}

/** A refused `authorize`: 401 without a user, 403 with one. */
export const deny = (action: string, user: unknown) =>
  Effect.fail(
    new BrickError({
      code: user == null ? "UNAUTHORIZED" : "FORBIDDEN",
      message: `Access denied for action '${action}'`,
      status: user == null ? 401 : 403,
    }),
  );

/** What a stage sees of a call. `input` is raw until the `input` stage replaces it with the decoded one. */
export interface Call {
  readonly input: unknown;
  readonly ctx: any;
  readonly error: ErrorHelpers<ErrorDefinitions>;
  readonly wire?: Wire | undefined;
  /** The id of the delivery, in a webhook that remembers the events it has handled. */
  readonly eventId?: string | undefined;
}

/** Continues a call with the next stage. */
export type Next = (call: Call) => Effect.Effect<unknown, unknown, any>;

/** One step of the pipeline. It runs `next` to continue, or fails to stop the call. */
export interface Stage {
  readonly name: string;
  readonly run: (
    call: Call,
    next: Next,
  ) => Effect.Effect<unknown, unknown, any>;
}

/**
 * The stages of an action, outermost first: `dashboard` → `checkInput` →
 * `input` → `sensitive` → `rateLimit` → `authorize` → `audit` → `output` →
 * `execute`. This is where the order of a call is decided, as in core. A stage
 * a call has no use for is left out.
 */
export function stagesOf(
  config: AnyActionConfig,
  host: ActionHost,
  /** The action these stages run, so `setActionAudit` can change how it is recorded. */
  action?: () => object,
): readonly Stage[] {
  const { name, input, checkInput, dashboard } = config;
  // Unknown input keys are rejected unless the action opts out with `strict: false`.
  const strict = config.strict ?? true;
  // A generator handler runs as `Effect.fn`: one span per call, named after the action.
  const spanName = host.name ? `${host.name}.${name}` : name;
  const execute = handler(spanName, config.execute);
  const authorize =
    config.authorize && handler(`${spanName}.authorize`, config.authorize);
  const output = config.runtimeOutput ?? config.output;
  const sensitive = sensitiveStage(
    { ...config, output },
    `Service '${host.name}' action '${name}'`,
    `${spanName}.reveal`,
  );
  const rateLimit = rateLimitStage(config, host);
  const audit = auditStage(
    config,
    host,
    action && (() => actionMeta(action()).audit),
  );
  const decode = input && {
    value: Schema.decodeUnknownEffect(Schema.toType(input)),
    json: Schema.decodeUnknownEffect(Schema.toCodecJson(input)),
    query: Schema.decodeUnknownEffect(
      Schema.toCodecArrayFromSingle(Schema.toCodecStringTree(input)),
    ),
    form: formDecoder(input),
    // No body at all: the schema's own decoding, so a default or a transformation still applies.
    absent: Schema.decodeUnknownEffect(input),
  };
  const check = output && {
    value: Schema.decodeUnknownEffect(Schema.toType(output)),
    json: Schema.encodeUnknownEffect(Schema.toCodecJson(output)),
  };
  const all = { errors: "all" } as const;
  // `strict` is about the input's keys: the output check still drops extra ones.
  const strictInput = {
    ...all,
    ...(strict && { onExcessProperty: "error" }),
  } as const;
  // Parse options reach every depth, so `true` decodes strictly, then forgives the nested extras it finds.
  const strictRoot = strict === true;
  const decodeInput = (call: Call) => {
    const run = (options: typeof strictInput | typeof all) =>
      decode![
        // No body is no value, as in core: decode it as one, not as JSON.
        call.input === undefined
          ? call.wire
            ? "absent"
            : "value"
          : (call.wire ?? "value")
      ](call.input, options);
    const reject = (
      error: Schema.SchemaError,
      options?: Parameters<typeof issuesOf>[2],
    ) =>
      Effect.fail(invalid(name, "input", issuesOf(error, call.input, options)));
    return run(strictInput).pipe(
      Effect.catch((error: Schema.SchemaError) =>
        !strictRoot
          ? reject(error)
          : run(all).pipe(
              Effect.matchEffect({
                onFailure: (plain: Schema.SchemaError) =>
                  // No extra key at the root: the plain decode's failures are the whole story, and include checks the strict decode never reached.
                  issuesOf(error, call.input, { extras: "rootOnly" }).length
                    ? reject(error, { extras: "ignoreNested" })
                    : reject(plain),
                onSuccess: (value) =>
                  issuesOf(error, call.input, { extras: "rootOnly" }).length
                    ? reject(error, { extras: "rootOnly" })
                    : Effect.succeed(value),
              }),
            ),
      ),
    );
  };
  return [
    ...(dashboard
      ? [
          {
            name: "dashboard",
            run: (call, next) =>
              call.ctx.dashboard
                ? next(call)
                : Effect.fail(
                    new BrickError({
                      code: "UNAUTHORIZED",
                      message: `Action '${name}' is only for the dashboard`,
                      status: 401,
                    }),
                  ),
          } satisfies Stage,
        ]
      : []),
    ...(checkInput
      ? [
          {
            name: "checkInput",
            run: (call, next) => {
              const issues = checkInput(call.input);
              return issues?.length
                ? Effect.fail(invalid(name, "input", issues))
                : next(call);
            },
          } satisfies Stage,
        ]
      : []),
    ...(decode
      ? [
          {
            name: "input",
            run: (call, next) =>
              decodeInput(call).pipe(
                Effect.flatMap((decoded) => next({ ...call, input: decoded })),
              ),
          } satisfies Stage,
        ]
      : []),
    ...(sensitive ? [sensitive] : []),
    ...(rateLimit ? [rateLimit] : []),
    ...(authorize
      ? [
          {
            name: "authorize",
            run: (call, next) =>
              authorize(call).pipe(
                Effect.flatMap((allowed) =>
                  allowed ? next(call) : deny(name, call.ctx.user),
                ),
              ),
          } satisfies Stage,
        ]
      : []),
    ...(audit ? [audit] : []),
    ...(check
      ? [
          {
            name: "output",
            run: (call, next) =>
              next(call).pipe(
                Effect.flatMap((result) =>
                  omittingUndefined<unknown, Schema.SchemaError, never>(
                    (value) => check[call.wire ? "json" : "value"](value, all),
                  )(result).pipe(
                    Effect.mapError((error: Schema.SchemaError) =>
                      invalid(name, "output", issuesOf(error, result)),
                    ),
                  ),
                ),
              ),
          } satisfies Stage,
        ]
      : []),
    { name: "execute", run: (call) => execute(call) } satisfies Stage,
  ];
}

/** Runs a call through its stages. */
export const runStages = (stages: readonly Stage[], call: Call) =>
  stages.reduceRight<Next>(
    (next, stage) => (current) => stage.run(current, next),
    () => Effect.die("A call needs a final stage"),
  )(call);

/** What an action needs of the service it was declared on. */
export interface ActionHost {
  readonly name: string;
  readonly hasIdentity: boolean;
  readonly storage: KeyValueStorage | undefined;
  readonly database: DatabaseHandle<any, any> | undefined;
  readonly resolveContext: (
    call?: CallContext,
  ) => Effect.Effect<unknown, unknown, any>;
}

/** Drops a deferred action's cached stages, so the next call builds them again. */
export const RESET_STAGES = Symbol.for("brickkit.effect.action.resetStages");

/**
 * Makes the action. With `deferred`, its stages are built on the first call
 * instead of now, once a service has taken the action: those that depend on
 * the service (rate limits, audit) then see it.
 */
export function createAction(
  host: ActionHost,
  config: AnyActionConfig,
  deferred = false,
): AnyAction {
  const own = () => action;
  let built = deferred ? undefined : stagesOf(config, host, own);
  const error = errorHelpers(config.errors);
  const execute = ({ input, ctx: callContext, wire }: ExecuteParams<any>) =>
    Effect.flatMap(host.resolveContext(callContext), (resolved) => {
      const stages = (built ??= stagesOf(config, host, own));
      const plugin = actionMeta(action).deps?.values;
      // A plugin's action runs with the plugin's deps, its file storages scoped to the caller's tenant.
      const ctx = plugin
        ? {
            ...(resolved as object),
            deps: scopeFiles(plugin, resolved as { user?: unknown }, host.name),
          }
        : resolved;
      return traceAction(
        host.name,
        config.name,
        wire !== undefined,
        runStages(stages, { input, ctx, error, wire }),
      );
    }).pipe(
      normalizeFailures({
        logger: callContext?.logger ?? defaultLogger,
        requestId: callContext?.requestId,
      }),
    );
  const action = {
    name: config.name,
    serviceName: host.name,
    config,
    run: (input?: unknown, ctx?: CallContext) => execute({ input, ctx }),
    execute,
  } as AnyAction;
  // A deferred action that ran before a service took it built its stages without the service.
  Object.defineProperty(action, RESET_STAGES, {
    value: () => void (built = deferred ? undefined : built),
  });
  return action;
}
