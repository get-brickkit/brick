import { type Context, Effect, Schema, SchemaAST } from "effect";
import {
  handler,
  type AnyHandled,
  type Handled,
  type Yielded,
} from "./handler";
import {
  Unauthorized,
  ValidationError,
  checkErrorClasses,
  normalizeFailures,
  withLogNote,
  type BrickError,
  type ErrorCheck,
  type ErrorClasses,
  type StandardError,
  type ValidationIssue,
} from "./errors";
import { actionMeta } from "./action-meta";
import { compiledDecoder, wireDecoder, wireEncoder } from "./compiled-schema";
import {
  defaultLogger,
  enterCall,
  inCall,
  type BaseContext,
  type CallContext,
} from "./context";
import type { DatabaseHandle } from "./db";
import type { KeyValueStorage } from "./storage";
import { auditStage, type AuditOptions } from "./audit";
import { withMiddleware, type AnyMiddleware, type Clean } from "./middleware";
import { formDecoder } from "./file-schema";
import { rateLimitStages, type RateLimits } from "./rate-limit";
import {
  runGuard,
  refuseIgnored,
  type AnyGuarded,
  type Guarded,
} from "./guard";
import { CurrentIdentity } from "./actor";
import { mayHoldUndefined, omittingUndefined } from "./omit-undefined";
import {
  checksEncoded,
  encodeLeft,
  hasSensitive,
  sensitiveStage,
  type Reveal,
} from "./sensitive";
import { traceAction } from "./telemetry";
import { issuesForLog, issuesOf, withoutThrownText } from "./validation-issues";

import { HTTP_METHODS, type HttpMethod } from "./client/http";
export { HTTP_METHODS, type HttpMethod };

/** A schema that needs no services to decode or encode. */
export type AnySchema = Schema.ConstraintCodec<any, any>;

export type InputOf<S> = S extends AnySchema ? S["Type"] : undefined;
export type ResultOf<S, A> = S extends AnySchema ? S["Type"] : A;
/** What `execute` and `guard` receive. */
export interface ActionParams<TInput, TCtx> {
  readonly input: InputOf<TInput>;
  readonly ctx: TCtx;
}

/** A `ctx` of no service in particular: the request fields, and anything else a service adds. */
export type ActionContext = BaseContext & { [key: string]: any };

/** The declaration of an action, but for what it does with the call. */
export interface ActionConfigBase<
  TInput extends AnySchema | undefined,
  TOutput extends AnySchema | undefined,
  TErrors extends ErrorClasses,
> {
  readonly name: string;
  readonly description?: string;
  /** POST unless set. GET and DELETE read their input from the query string. */
  readonly method?: HttpMethod;
  /** Relative to the service's route: `/documents/:name`. Path parameters are strings: decode them with `Schema.NumberFromString` and the like. */
  readonly path?: string;
  readonly tags?: readonly string[];
  /**
   * The status of a successful call over HTTP: 200 unless set, for example `201` on an action that creates.
   * A 2xx; `204` and `205` answer without a body. A failure keeps its own status. OpenAPI documents it as the success response.
   */
  readonly status?: number;
  /** Skips the service's middleware: anyone may call it, and it cannot read what the middleware provides (`yield* Actor` is a type error). A `guard` can still refuse the call. */
  readonly public?: boolean;
  /** The events the action emits, for the architecture and the dashboard. It documents; it does not check what `execute` records. */
  readonly emits?: readonly string[];
  /** Decoded from the call: the JSON body, the query string, or the value `run` is given. */
  readonly input?: TInput;
  /** The result is checked against it, and encoded for the response. */
  readonly output?: TOutput;
  /**
   * The error classes `execute` may fail with besides the standard ones (`NotFound`,
   * `Forbidden`...). Each is a `Schema.TaggedError` with an `httpApiStatus`; its wire
   * `code` is its tag in SCREAMING_SNAKE_CASE unless a `brickCode` says otherwise.
   * OpenAPI and the client contract list them.
   */
  readonly errors?: TErrors;
  /**
   * Rejects keys the `input` schema does not declare (the default); `false` drops them instead.
   * `true` checks the root object only:
   * extra keys inside nested objects are still dropped. `"deep"` checks every object.
   */
  readonly strict?: boolean | "deep";
  /** Runs on the raw input before it is decoded. Returns the issues that reject it. */
  readonly checkInput?: (
    input: unknown,
  ) => ReadonlyArray<ValidationIssue> | undefined;
  /** Only the dashboard may call it: through its `/app/*` proxy, which signs the caller. Anyone else gets `UNAUTHORIZED` (401). Read who it is with `yield* DashboardIdentity`. */
  readonly dashboard?: boolean;
}

/**
 * The declaration of an action. `guard` runs after the service's middleware
 * and the rate limit, before `execute`: it fails to refuse the call
 * (`Unauthorized` answers 401, `Forbidden` 403) and succeeds with nothing to
 * let it go ahead. Both may be a generator, which Brick runs as
 * `Effect.fn("<service>.<action>")`, or an Effect.
 */
export interface ActionConfig<
  TInput extends AnySchema | undefined,
  TOutput extends AnySchema | undefined,
  TErrors extends ErrorClasses,
  TCtx,
  A,
  E,
  R,
  G extends Yielded = never,
  EG = never,
  RG = never,
  GG extends Yielded = never,
> extends ActionConfigBase<TInput, TOutput, TErrors> {
  readonly guard?: (
    params: ActionParams<TInput, TCtx>,
  ) => Guarded<EG, RG, GG> & ErrorCheck<EG | Effect.Error<GG>, TErrors>;
  readonly execute: (
    params: ActionParams<TInput, TCtx>,
  ) => Handled<ResultOf<TOutput, A>, E, R, G> &
    ErrorCheck<E | Effect.Error<G>, TErrors>;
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
    readonly guard?: (params: any) => AnyGuarded;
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

/** A declared action: serve it with `Brick.App`, or call it with `run`. */
export interface Action<
  TInput extends AnySchema | undefined,
  TOutput extends AnySchema | undefined,
  TErrors extends ErrorClasses,
  A,
  R,
> {
  readonly name: string;
  readonly serviceName: string;
  readonly config: ActionConfigBase<TInput, TOutput, TErrors> &
    Pick<AnyActionConfig, "guard" | "execute" | "rateLimit">;
  /** Whether something other than `execute` checks the caller: a `guard`, or the service's middleware (unless the action is public). */
  readonly guarded: boolean;
  /**
   * Run the whole call in-process, as over HTTP: resolve the context, check the
   * middleware, input, guard, execute, check the output. Fails with one of the action's
   * declared errors or a standard one; anything else that goes wrong is logged
   * and becomes an `InternalServerError` (500).
   */
  run(
    ...args: RunArgs<TInput>
  ): Effect.Effect<
    ResultOf<TOutput, A>,
    InstanceType<TErrors[number]> | StandardError,
    Clean<R>
  >;
  execute(
    params: ExecuteParams<TInput>,
  ): Effect.Effect<
    ResultOf<TOutput, A>,
    InstanceType<TErrors[number]> | StandardError,
    Clean<R>
  >;
  /**
   * Type only, never set: what the action needs, with the services its
   * middleware provides marked (`Via`). `Brick.App({ actions })` reads it.
   */
  readonly "~requires"?: R;
  /** Set on a webhook, for the server and OpenAPI. */
  readonly webhook?: {
    readonly maxBodyBytes: number;
    readonly replay: false | { readonly ttlMs: number };
    /** Where it is served, when it is not under the service's route. */
    readonly absolutePath?: string;
  };
  /** Set on a webhook: answers a delivery, given the request. The result may be a `Response`. */
  readonly deliver?: (
    request: Request,
    ctx: CallContext,
    /** The route's path parameters, decoded. */
    params?: Readonly<Record<string, string>>,
  ) => Effect.Effect<unknown, BrickError | StandardError, Clean<R>>;
}

/** Any action, whatever its schemas. */
export type AnyAction = Action<any, any, any, any, any>;

/** An action as the server calls it: `serve` is `execute` with its failures as they came, which the server turns into the error JSON itself. */
export interface ServedAction extends AnyAction {
  readonly serve: AnyAction["execute"];
  /**
   * The call of a request, made before its fiber: what the fiber starts with, and
   * what it runs once the input is read. `undefined` when only an Effect can make
   * the call's `ctx`: `serve` it then.
   */
  readonly enter: (
    call: CallContext,
    services: Context.Context<any>,
  ) =>
    | {
        readonly services: Context.Context<any>;
        readonly run: (
          params: Pick<ExecuteParams<any>, "input" | "wire">,
        ) => Effect.Effect<unknown, unknown, any>;
      }
    | undefined;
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

/** A struct with no fields. The key it names is one that no value fits. */
const NoFields = Schema.Struct({
  "": Schema.optionalKey(
    Schema.Never.annotate({ message: "Unexpected property" }),
  ),
});

/**
 * The schema that decodes `input`. Effect accepts any value but null for
 * `Schema.Struct({})` and keeps its keys, whatever the parse options say.
 * shortcut: a nested `Schema.Struct({})` still keeps its keys, since only
 * effect's internals can replace a node; close it when a user needs it.
 */
const decodable = (input: AnySchema): AnySchema => {
  const { ast } = input;
  return ast._tag === "Objects" &&
    !ast.propertySignatures.length &&
    !ast.indexSignatures.length &&
    !ast.checks &&
    !ast.encoding
    ? NoFields
    : input;
};

/** What a stage sees of a call. `input` is raw until the `input` stage replaces it with the decoded one. */
export interface Call {
  readonly input: unknown;
  readonly ctx: any;
  readonly wire?: Wire | undefined;
  /** The id of the delivery, in a webhook that remembers the events it has handled. */
  readonly eventId?: string | undefined;
  /** The body of a webhook delivery, exactly as it arrived. */
  readonly rawBody?: Uint8Array | undefined;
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
 * `input` → `rateLimit` (per ip or function) → `middleware` → `sensitive` →
 * `rateLimit` (per actor) → `guard` → `audit` → `output` → `execute`. This is where the order of a call is decided. A stage
 * a call has no use for is left out.
 */
export function stagesOf(
  config: AnyActionConfig,
  host: ActionHost,
  /** The action these stages run, so `setActionAudit` can change how it is recorded. */
  action?: () => object,
  /** Whether the stages run in the call of their `ctx` already, so no callback has to enter it. */
  entered = false,
): readonly Stage[] {
  const { name, checkInput, dashboard } = config;
  const input = config.input && decodable(config.input);
  // Unknown input keys are rejected unless the action opts out with `strict: false`.
  const strict = config.strict ?? true;
  // A generator handler runs as `Effect.fn`: one span per call, named after the action.
  const spanName = host.name ? `${host.name}.${name}` : name;
  const execute = handler(spanName, config.execute, entered);
  const guard =
    config.guard && handler(`${spanName}.guard`, config.guard, entered);
  // A public action skips the middleware, so it never sees what it provides.
  const middlewares = config.public ? [] : host.middleware;
  const output = config.runtimeOutput ?? config.output;
  const rateLimit = rateLimitStages(config, host);
  const audit = auditStage(
    config,
    host,
    action && (() => actionMeta(action()).audit),
  );
  const decode = input && {
    value: compiledDecoder(Schema.toType(input)),
    json: wireDecoder(Schema.toCodecJson(input)),
    query: wireDecoder(
      Schema.toCodecArrayFromSingle(Schema.toCodecStringTree(input)),
    ),
    form: formDecoder(input),
    // No body at all: the schema's own decoding, so a default or a transformation still applies.
    absent: Schema.decodeUnknownEffect(input),
  };
  const valueOutput = output && Schema.toType(output);
  const jsonOutput = output && Schema.toCodecJson(output);
  const check = valueOutput &&
    jsonOutput && {
      value: compiledDecoder(valueOutput),
      json: wireEncoder(jsonOutput),
      ast: (wire: boolean) =>
        wire ? SchemaAST.flip(jsonOutput.ast) : valueOutput.ast,
    };
  const all = { errors: "all" } as const;
  const failsOutput =
    (result: unknown, ran: SchemaAST.AST) => (error: Schema.SchemaError) =>
      withLogNote(
        invalid(name, "output", issuesOf(error, result)),
        Effect.isEffect(result)
          ? "The handler returned an Effect as its result. Write `return yield* ...`"
          : issuesForLog(error, ran),
      );
  const omitting = omittingUndefined<unknown, Schema.SchemaError, never>;
  const mayHold = valueOutput && mayHoldUndefined(valueOutput.ast);
  const checkOutput = (as: "value" | "json", result: unknown) => {
    const run = (value: unknown) => check![as](value, all);
    return Effect.mapErrorEager(
      withoutThrownText(
        `the output schema of action '${name}'`,
        mayHold
          ? omitting(run)(result)
          : // It refuses an `undefined`, so only then is there a key to leave out.
            Effect.catchEager(run(result), () => omitting(run)(result)),
      ),
      failsOutput(result, check!.ast(as === "json")),
    );
  };
  const sensitive = sensitiveStage(
    { ...config, output },
    `Service '${host.name}' action '${name}'`,
    (whole, left) =>
      withoutThrownText(
        `the output schema of action '${name}'`,
        encodeLeft(output!.ast, whole, left, (error, ran) =>
          failsOutput(whole, ran)(error),
        ),
      ),
    `${spanName}.reveal`,
  );
  /** The `sensitive` stage encodes what it leaves of the output. */
  const encodesLater = hasSensitive(output);
  // `strict` is about the input's keys: the output check still drops extra ones.
  const strictInput = {
    ...all,
    ...(strict && { onExcessProperty: "error" }),
  } as const;
  // Parse options reach every depth, so `true` decodes strictly, then forgives the nested extras it finds.
  const strictRoot = strict === true;
  const decodeInput = (call: Call) => {
    const run = (options: typeof strictInput | typeof all) =>
      decode[
        // No body is no value: decode it as one, not as JSON.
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
    const decoded = Effect.catchEager(
      run(strictInput) as Effect.Effect<unknown, Schema.SchemaError>,
      (error) =>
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
    );
    return withoutThrownText(`the input schema of action '${name}'`, decoded);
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
                    new Unauthorized({
                      message: `Action '${name}' is only for the dashboard`,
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
              Effect.flatMapEager(decodeInput(call), (decoded) =>
                next({ ...call, input: decoded }),
              ),
          } satisfies Stage,
        ]
      : []),
    ...(rateLimit.before ? [rateLimit.before] : []),
    ...(config.public
      ? [
          {
            name: "public",
            // A public action has no identity of its own, whoever called it in-process.
            run: (call, next) =>
              Effect.provideService(next(call), CurrentIdentity, null),
          } satisfies Stage,
        ]
      : []),
    ...(middlewares.length
      ? [
          {
            name: "middleware",
            run: (call, next) =>
              withMiddleware(
                host.name,
                middlewares,
                call.ctx.request,
                call.wire !== undefined,
              )(next(call)),
          } satisfies Stage,
        ]
      : []),
    ...(sensitive ? [sensitive] : []),
    ...(rateLimit.after ? [rateLimit.after] : []),
    ...(guard
      ? [
          {
            name: "guard",
            run: (call, next) =>
              runGuard(`Action '${name}'`, guard(call)).pipe(
                Effect.flatMap(() => next(call)),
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
              Effect.flatMap(next(call), (result) => {
                if (!call.wire || !encodesLater)
                  return checkOutput(call.wire ? "json" : "value", result);
                const value = checkOutput("value", result);
                // What it encodes to has checks too, which the stage cannot ask of a part.
                return checksEncoded(output!.ast)
                  ? Effect.tap(value, (whole) => checkOutput("json", whole))
                  : value;
              }),
          } satisfies Stage,
        ]
      : []),
    { name: "execute", run: (call) => execute(call) } satisfies Stage,
  ];
}

/** The stages as one function of a call. */
const composeStages = (stages: readonly Stage[]) =>
  stages.reduceRight<Next>(
    (next, stage) => (current) => stage.run(current, next),
    () => Effect.die("A call needs a final stage"),
  );

/** Runs a call through its stages. */
export const runStages = (stages: readonly Stage[], call: Call) =>
  composeStages(stages)(call);

/** What an action needs of the service it was declared on. */
export interface ActionHost {
  readonly name: string;
  /** What runs once per call, before the action's own stages. */
  readonly middleware: readonly AnyMiddleware[];
  /** Whether a middleware declares an `identity`, which `rateLimit` per `"actor"` and the audit log need. */
  readonly hasIdentity: boolean;
  readonly storage: KeyValueStorage | undefined;
  readonly database: DatabaseHandle<any, any> | undefined;
  readonly resolveContext: (
    call?: CallContext,
  ) => Effect.Effect<unknown, unknown, any>;
  /** `resolveContext` at once, from the app's services. `undefined` when it cannot. */
  readonly contextNow: (
    call: CallContext,
    services: Context.Context<any>,
  ) => (BaseContext & { readonly db?: unknown }) | undefined;
}

/** Makes the action that `service.action` returns. */
export function createAction(
  host: ActionHost,
  config: AnyActionConfig,
): AnyAction {
  refuseIgnored(
    "action",
    `Service '${host.name}' action '${config.name}'`,
    config,
  );
  checkErrorClasses(
    `Service '${host.name}' action '${config.name}'`,
    config.errors,
  );
  if (
    config.status !== undefined &&
    !(
      Number.isInteger(config.status) &&
      config.status >= 200 &&
      config.status < 300
    )
  )
    throw new Error(
      `Service '${host.name}' action '${config.name}': status must be a 2xx integer, got ${config.status}`,
    );
  const runCall = composeStages(stagesOf(config, host, () => action, true));
  const serve = ({ input, ctx: callContext, wire }: ExecuteParams<any>) =>
    Effect.flatMap(host.resolveContext(callContext), (ctx) =>
      traceAction(
        host.name,
        config.name,
        wire !== undefined,
        inCall(ctx, runCall({ input, ctx, wire })),
      ),
    );
  const execute = (params: ExecuteParams<any>) =>
    normalizeFailures({
      logger: defaultLogger,
      requestId: params.ctx?.requestId,
    })(serve(params));
  const action = {
    name: config.name,
    serviceName: host.name,
    config,
    run: (input?: unknown, ctx?: CallContext) => execute({ input, ctx }),
    execute,
    serve,
    enter: ((call, services) => {
      const ctx = host.contextNow(call, services);
      return (
        ctx && {
          services: enterCall(services, ctx),
          run: ({ input, wire }) => runCall({ input, ctx, wire }),
        }
      );
    }) satisfies ServedAction["enter"],
    get guarded() {
      return (
        config.guard !== undefined ||
        (!config.public && host.middleware.length > 0)
      );
    },
  };
  return action;
}
