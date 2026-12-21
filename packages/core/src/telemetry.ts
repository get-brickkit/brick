import { AsyncLocalStorage } from "node:async_hooks";
import { formatWithOptions } from "node:util";
import {
  Cause,
  Context,
  Effect,
  Exit,
  Layer,
  Option,
  Result,
  Tracer,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { OtlpSerialization, OtlpTracer } from "effect/observability";
import { Statement } from "effect/sql";
import { codeOf, failureOfCause, statusOf } from "./errors";
import { ATTR, GLOBAL_SYMBOL, SPAN } from "./client/telemetry-names";

const MAX_TEXT_LENGTH = 500;
const MAX_STATEMENT_LENGTH = 2000;
const MAX_LOG_LENGTH = 4000;
const MAX_LOGS_PER_SPAN = 100;
const MAX_FINISHED = 10_000;
const SQL_SPAN = "brick.sql";
const SQL_TEXT = "db.query.text";
const SQL_SYSTEM = "db.system.name";
const SQL_METHOD = "effect.sql.method";
const FETCH_INSTRUMENTED = Symbol.for("brickkit.core.telemetry.fetch");

export type SpanAttributes = Record<string, unknown>;

export interface SpanEventRecord {
  name: string;
  timeMs: number;
  attributes: SpanAttributes;
}

/** A span began. The dashboard shows it as a request in flight. */
export interface SpanStartRecord {
  phase: "start";
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startMs: number;
  attributes: SpanAttributes;
}

/** A span ended, with everything the dashboard shows of it. */
export interface SpanEndRecord {
  phase: "end";
  traceId: string;
  spanId: string;
  name: string;
  endMs: number;
  status: "unset" | "ok" | "error";
  statusMessage?: string;
  attributes: SpanAttributes;
  events: SpanEventRecord[];
}

/** What the dashboard reads: the records of the CLI's own tracer, in the same shape. */
export type TelemetryRecord = SpanStartRecord | SpanEndRecord;

/** A span that ended, whole. */
export interface FinishedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: Tracer.SpanKind;
  startMs: number;
  endMs: number;
  status: "unset" | "error";
  statusMessage?: string;
  attributes: SpanAttributes;
  events: SpanEventRecord[];
}

/** The span listeners `brick dev` or the Vite plugin registered by name for their dashboard. */
export const cliListeners = () =>
  (globalThis as Record<symbol, unknown>)[
    Symbol.for(GLOBAL_SYMBOL.spanListeners)
  ] as Set<(records: TelemetryRecord[]) => void> | undefined;

/**
 * The spans of this process, in memory: the finished ones (the newest 10,000)
 * for whoever reads them, and a feed of start and end records for a dashboard.
 */
export class SpanStore {
  readonly #finished: FinishedSpan[] = [];
  readonly #listeners = new Set<(records: TelemetryRecord[]) => void>();

  /** Our own subscribers, and those a CLI registered by name before this package loaded. */
  #audience(): Iterable<(records: TelemetryRecord[]) => void> {
    const shared = cliListeners();
    return shared?.size ? [...this.#listeners, ...shared] : this.#listeners;
  }

  /** The finished spans, oldest first. */
  spans(): readonly FinishedSpan[] {
    return this.#finished;
  }

  clear(): void {
    this.#finished.length = 0;
  }

  /** Call `listener` with each record as it happens. Returns the function that stops it. */
  subscribe(listener: (records: TelemetryRecord[]) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** @internal */
  start(record: SpanStartRecord): void {
    for (const listener of this.#audience()) listener([record]);
  }

  /** @internal */
  finish(span: FinishedSpan): void {
    this.#finished.push(span);
    if (this.#finished.length > MAX_FINISHED) this.#finished.shift();
    const audience = this.#audience();
    if (audience === this.#listeners && this.#listeners.size === 0) return;
    const record: SpanEndRecord = {
      phase: "end",
      traceId: span.traceId,
      spanId: span.spanId,
      name: span.name,
      endMs: span.endMs,
      status: span.status,
      ...(span.statusMessage === undefined
        ? {}
        : { statusMessage: span.statusMessage }),
      attributes: span.attributes,
      events: span.events,
    };
    for (const listener of audience) listener([record]);
  }
}

/** Shared through `globalThis`, because the CLI and the app may each hold their own copy of Brick. */
export const spanStore: SpanStore = ((globalThis as Record<symbol, unknown>)[
  Symbol.for(GLOBAL_SYMBOL.spans)
] ??= new SpanStore()) as SpanStore;

const truncate = (text: string, limit = MAX_TEXT_LENGTH) =>
  text.length > limit ? `${text.slice(0, limit)}…` : text;

const toMs = (nanos: bigint) => Number(nanos) / 1e6;
const nowNanos = () =>
  BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6));

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

type SpanOptions = Parameters<Tracer.Tracer["span"]>[0];

/** A span of the app's tracer: records what the dashboard reads when it starts and ends, and hands it to the OTLP tracer when there is one. */
class BrickSpan extends Tracer.NativeSpan {
  readonly #sql: boolean;
  readonly #options: SpanOptions;
  readonly #otlp: Tracer.Tracer | undefined;
  #started = false;
  #failure: { message: string } | undefined;
  #logs = 0;

  constructor(options: SpanOptions, otlp?: Tracer.Tracer) {
    super(options);
    this.#options = options;
    this.#otlp = otlp;
    this.#sql = options.name === SQL_SPAN;
    queueMicrotask(() => this.#begin());
  }

  #begin(): void {
    if (this.#started) return;
    this.#started = true;
    const parent = Option.getOrUndefined(this.parent);
    // A child that ends before its parent's microtask runs must not report first.
    if (parent instanceof BrickSpan) parent.#begin();
    spanStore.start({
      phase: "start",
      traceId: this.traceId,
      spanId: this.spanId,
      ...(parent && { parentSpanId: parent.spanId }),
      name: this.name,
      startMs: toMs(this.status.startTime),
      attributes: this.#snapshot(),
    });
  }

  #snapshot(): SpanAttributes {
    const attributes: SpanAttributes = {};
    for (const [key, value] of this.attributes)
      attributes[key] =
        typeof value === "string" ? truncate(value, MAX_LOG_LENGTH) : value;
    return attributes;
  }

  override attribute(key: string, value: unknown): void {
    if (this.status._tag === "Ended") return;
    if (this.#sql) {
      if (key === SQL_METHOD) return;
      if (key === SQL_SYSTEM) return super.attribute(ATTR.dbSystem, value);
      if (key === SQL_TEXT) {
        const sql = String(value);
        const operation = sql.trim().split(/\s+/, 1)[0]?.toUpperCase() || "SQL";
        Object.assign(this, { name: `SQL ${operation}` });
        super.attribute(ATTR.dbOperation, operation);
        return super.attribute(
          ATTR.dbStatement,
          truncate(sql, MAX_STATEMENT_LENGTH),
        );
      }
    }
    super.attribute(key, value);
  }

  /** Add an `Effect.log` line to the span, up to 100 of them. */
  log(level: string, message: string): void {
    if (this.status._tag === "Ended") return;
    if (++this.#logs > MAX_LOGS_PER_SPAN)
      return super.attribute(ATTR.logsDropped, this.#logs - MAX_LOGS_PER_SPAN);
    this.event(SPAN.logEvent, nowNanos(), {
      [ATTR.logLevel]: level,
      [ATTR.logMessage]: message,
    });
  }

  #fail(error: unknown, endTime: bigint): void {
    const named = error instanceof Error;
    this.event(SPAN.exceptionEvent, endTime, {
      "exception.type": named ? error.name : typeof error,
      [ATTR.exceptionMessage]: messageOf(error),
      ...(named && error.stack ? { [ATTR.exceptionStack]: error.stack } : {}),
    });
    this.#failure = { message: truncate(messageOf(error)) };
  }

  #record(cause: Cause.Cause<unknown>, endTime: bigint): void {
    const found = Cause.findError(cause);
    const error = failureOfCause(cause);
    if (error) {
      super.attribute(ATTR.errorCode, codeOf(error));
      super.attribute(ATTR.errorStatus, statusOf(error));
      super.attribute(ATTR.errorMessage, truncate(error.message));
      if (statusOf(error) >= 500) this.#fail(error, endTime);
      return;
    }
    const defect = Cause.findDefect(cause);
    const thrown = Result.isSuccess(found)
      ? found.success
      : Result.isSuccess(defect)
        ? defect.success
        : Cause.squash(cause);
    if (this.attributes.has(ATTR.action)) {
      super.attribute(ATTR.errorCode, "INTERNAL_SERVER_ERROR");
      super.attribute(ATTR.errorStatus, 500);
      super.attribute(ATTR.errorMessage, "Internal Server Error");
    }
    this.#fail(thrown, endTime);
  }

  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
    if (this.status._tag === "Ended") return;
    this.#begin();
    if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause))
      this.#record(exit.cause, endTime);
    const http = this.attributes.get(ATTR.httpStatus);
    if (
      typeof http === "number" &&
      http >= (this.kind === "client" ? 400 : 500)
    )
      this.#failure ??= { message: `HTTP ${http}` };
    super.end(endTime, exit);
    const parent = Option.getOrUndefined(this.parent);
    spanStore.finish({
      traceId: this.traceId,
      spanId: this.spanId,
      ...(parent && { parentSpanId: parent.spanId }),
      name: this.name,
      kind: this.kind,
      startMs: toMs(this.status.startTime),
      endMs: toMs(endTime),
      status: this.#failure ? "error" : "unset",
      ...(this.#failure && { statusMessage: this.#failure.message }),
      attributes: this.#snapshot(),
      events: this.events.map(([name, time, attributes]) => ({
        name,
        timeMs: toMs(time),
        attributes,
      })),
    });
    this.#export(endTime, exit);
  }

  /**
   * The OTLP tracer makes its span at the end, from this one's final state, and
   * under its ids, so a trace the exporter sends has the shape the store has.
   */
  #export(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
    if (!this.#otlp) return;
    const span = this.#otlp.span({ ...this.#options, name: this.name });
    if (!(span instanceof Tracer.NativeSpan)) {
      // The exporter's span is its own class, with the same public fields.
      Object.assign(span, { _traceId: this.traceId, _spanId: this.spanId });
    } else {
      span._traceId = this.traceId;
      span._spanId = this.spanId;
    }
    for (const [key, value] of this.attributes) span.attribute(key, value);
    for (const [name, time, attributes] of this.events)
      span.event(name, time, attributes);
    span.end(endTime, exit);
  }
}

/**
 * The span the code running now belongs to. Effect runs each step of a fiber
 * inside it, so a promise an action starts keeps it across its `await`s.
 */
const running = new AsyncLocalStorage<BrickSpan>();

/**
 * The tracer of an app with `telemetry`. A statement outside any span is not
 * recorded, as core records none outside a request.
 */
const makeBrickTracer = (otlp?: Tracer.Tracer): Tracer.Tracer =>
  Tracer.make({
    span: (options) =>
      options.name === SQL_SPAN && Option.isNone(options.parent)
        ? new Tracer.NativeSpan(options)
        : new BrickSpan(options, otlp),
    context: (primitive, fiber) => {
      const span = fiber.cache.span;
      return span instanceof BrickSpan
        ? running.run(span, () => primitive["~effect/Effect/evaluate"](fiber))
        : primitive["~effect/Effect/evaluate"](fiber);
    },
  });

export const brickTracer: Tracer.Tracer = makeBrickTracer();

/** Provided when the app has `telemetry`: what the stages check before they add a span. */
export class Telemetry extends Context.Service<Telemetry, SpanStore>()(
  "@brickkit/core/Telemetry",
) {}

/**
 * Turns the app's tracing on: its tracer, the span store, and SQL statements
 * named `SQL <OPERATION>` with `db.system`, `db.operation` and `db.statement`.
 */
export const telemetryLayer: Layer.Layer<Telemetry> = Layer.mergeAll(
  Layer.succeed(Telemetry)(spanStore),
  Layer.succeed(Tracer.Tracer)(brickTracer),
  Layer.succeed(Statement.SpanNameGenerator)(() => SQL_SPAN),
) as Layer.Layer<Telemetry>;

/** Where `Brick.App({ telemetry: { otlp } })` sends spans, over OTLP/HTTP as JSON. */
export interface OtlpOptions {
  /** The traces endpoint, such as `http://localhost:4318/v1/traces`. */
  url: string;
  /** Request headers, such as an API key. */
  headers?: Record<string, string>;
  /** Names the service in the backend. */
  resource?: {
    serviceName?: string;
    serviceVersion?: string;
    attributes?: Record<string, unknown>;
  };
  /** How often a batch is sent, as a Duration (default `"5 seconds"`). */
  exportInterval?: Parameters<typeof OtlpTracer.layer>[0]["exportInterval"];
}

/** The `telemetry` option's object form. */
export interface TelemetryOptions {
  /**
   * Also export spans over OTLP/HTTP (JSON). An object names the endpoint; `true`
   * reads the standard `OTEL_EXPORTER_OTLP_ENDPOINT` (or `_TRACES_ENDPOINT`),
   * `OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_SDK_DISABLED`, and exports only when
   * `OTEL_TRACES_EXPORTER=otlp`, an endpoint and `OTEL_SERVICE_NAME` are all
   * set. Spans still go to Brick's store too.
   */
  otlp?: true | OtlpOptions;
}

/**
 * `telemetryLayer`, and the OTLP export when `otlp` asks for it. The exporter
 * sends batches in the background and flushes them when the app stops.
 */
export const telemetryLayerOf = (
  otlp?: TelemetryOptions["otlp"],
): Layer.Layer<Telemetry> => {
  if (!otlp) return telemetryLayer;
  const exporter = (
    otlp === true
      ? OtlpTracer.layerFromConfig()
      : OtlpTracer.layer({
          url: otlp.url,
          ...(otlp.headers && { headers: otlp.headers }),
          ...(otlp.resource && { resource: otlp.resource }),
          ...(otlp.exportInterval && { exportInterval: otlp.exportInterval }),
        })
  ).pipe(
    Layer.provide(OtlpSerialization.layerJson),
    Layer.provide(FetchHttpClient.layer),
  );
  return Layer.effectContext(
    Effect.gen(function* () {
      // The exporter's layer holds the OTLP tracer too, though it is typed as the flusher.
      const built = yield* Layer.build(exporter);
      const tracer = Context.getOption(
        built as unknown as Context.Context<Tracer.Tracer>,
        Tracer.Tracer,
      );
      return Context.make(Telemetry, spanStore).pipe(
        Context.add(
          Tracer.Tracer,
          makeBrickTracer(Option.getOrUndefined(tracer)),
        ),
        Context.add(Statement.SpanNameGenerator, () => SQL_SPAN),
      );
    }),
  ) as unknown as Layer.Layer<Telemetry>;
};

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/** The caller's span, from a W3C `traceparent` header. */
function externalParent(
  header: string | null,
): Tracer.ExternalSpan | undefined {
  const match = header ? TRACEPARENT.exec(header) : null;
  if (!match || /^0+$/.test(match[1]!) || /^0+$/.test(match[2]!))
    return undefined;
  return Tracer.externalSpan({
    traceId: match[1]!,
    spanId: match[2]!,
    sampled: (parseInt(match[3]!, 16) & 1) === 1,
  });
}

/** The `traceparent` a response carries, so the caller can continue the trace. */
export const traceparentOf = (span: Tracer.Span) =>
  `00-${span.traceId}-${span.spanId}-${span.sampled ? "01" : "00"}`;

/**
 * Run `body` inside a server span for one HTTP request. The span continues the
 * caller's trace when a W3C `traceparent` arrives. `body` gets the span, so it
 * can answer with the trace id and record the response.
 */
export function traceRequest<A, E, R>(
  request: Request,
  method: string,
  route: string,
  body: (span: Tracer.Span) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  const parent = externalParent(request.headers.get("traceparent"));
  return Effect.useSpan(
    `${method} ${route}`,
    {
      kind: "server",
      ...(parent && { parent }),
      attributes: {
        [ATTR.httpMethod]: method,
        [ATTR.httpRoute]: route,
        [ATTR.urlPath]: new URL(request.url).pathname,
      },
    },
    (span) =>
      body(span).pipe(
        Effect.withParentSpan(span, { captureStackTrace: false }),
      ),
  );
}

/** One socket connection's span: from upgrade to close, the parent of what each callback runs. */
export interface SocketSpan {
  readonly span: Tracer.Span;
  /** Links a trace that only arrives in a frame; a started span cannot be re-parented. */
  link(traceparent: string): void;
  /** Ends the span with `attributes`; a `failure` marks it as an error. */
  end(attributes: SpanAttributes, failure?: unknown): void;
}

/**
 * Start `name` as a server span for a WebSocket upgrade, continuing the
 * caller's trace when a W3C `traceparent` arrives. It stays open until `end`,
 * so it is made by hand: `Effect.useSpan` would end it with its first callback.
 */
export function startSocketSpan(
  name: string,
  request: Request,
  attributes: SpanAttributes,
  // The app's tracer, which exports over OTLP when the app asks for it.
  tracer: Tracer.Tracer = brickTracer,
): SocketSpan {
  const parent = externalParent(request.headers.get("traceparent"));
  const span = tracer.span({
    name,
    parent: parent ? Option.some(parent) : Option.none(),
    annotations: Context.empty(),
    links: [],
    startTime: nowNanos(),
    kind: "server",
    root: !parent,
    sampled: parent?.sampled ?? true,
  });
  const record = (values: SpanAttributes) => {
    for (const [key, value] of Object.entries(values))
      span.attribute(key, value);
  };
  record({
    [ATTR.httpMethod]: "GET",
    [ATTR.urlPath]: new URL(request.url).pathname,
    ...attributes,
  });
  return {
    span,
    link(traceparent) {
      const linked = externalParent(traceparent);
      if (linked) span.addLinks([{ span: linked, attributes: {} }]);
    },
    end(final, failure) {
      record(final);
      span.end(
        nowNanos(),
        failure === undefined ? Exit.void : Exit.die(failure),
      );
    },
  };
}

/**
 * Wrap a raw route handler so each of its requests gets a server span in
 * Brick's span store (`spanStore`, which `brick dev` and the dashboard read).
 * For routes you serve yourself around `app.fetch`: they are outside actions
 * and endpoints, so `Brick.App({ telemetry })` does not reach them. The span
 * continues the caller's `traceparent`.
 *
 * @param route - The route as it should read in the trace, such as `/raw/:id`.
 * @example
 * Bun.serve({ routes: { "/hook": traceRoute("/hook", (request) => new Response("ok")) } });
 */
export function traceRoute(
  route: string,
  handler: (request: Request) => Response | Promise<Response>,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const exit = await Effect.runPromiseExit(
      traceRequest(request, request.method, route, (span) =>
        Effect.tryPromise({
          try: async () => handler(request),
          catch: (error) => error,
        }).pipe(
          Effect.tap((response) =>
            Effect.sync(() =>
              recordResponse(
                span,
                response,
                request.headers.get("x-trace-id") ?? span.traceId,
              ),
            ),
          ),
        ),
      ).pipe(Effect.provide(telemetryLayer)),
    );
    // The handler's own error, not Effect's wrapper of it.
    if (Exit.isSuccess(exit)) return exit.value;
    throw Cause.squash(exit.cause);
  };
}

/**
 * Record how a request ended: its status and the trace id the caller can quote.
 * A server fault (5xx) also keeps its code, as the dashboard's errors view lists it.
 */
export function recordResponse(
  span: Tracer.Span,
  response: { status: number },
  traceId: string,
  failure?: { code: string; status: number; message: string },
): void {
  span.attribute(ATTR.httpStatus, response.status);
  span.attribute(ATTR.traceId, traceId);
  if (!failure) return;
  span.attribute(ATTR.errorCode, failure.code);
  span.attribute(ATTR.errorStatus, failure.status);
  span.attribute(ATTR.errorMessage, truncate(failure.message));
}

/**
 * Wrap a call of an action in a span. Over HTTP (`wire`) it is `action
 * <service>.<action>`. In-process it is `rpc <service>.<action>`, and only
 * inside a call that is already traced. Without `telemetry` it adds nothing.
 */
export function traceAction<A, E, R>(
  service: string,
  action: string,
  wire: boolean,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.flatMap(
    Effect.all([
      Effect.serviceOption(Telemetry),
      Effect.withFiber((fiber) =>
        Effect.succeed(fiber.cache.span !== undefined),
      ),
    ]),
    ([telemetry, traced]) =>
      Option.isNone(telemetry) || (!wire && !traced)
        ? effect
        : Effect.withSpan(
            `${wire ? SPAN.actionPrefix : SPAN.rpcPrefix}${service}.${action}`,
            {
              attributes: { [ATTR.service]: service, [ATTR.action]: action },
            },
            { captureStackTrace: false },
          )(effect),
  );
}

/**
 * Run one try of a schedule as a root span, `schedule <name>`, so the SQL,
 * fetch calls and log lines of the run share its trace. Never a child of
 * whatever started the tick, such as the request that triggered it.
 */
export function traceScheduleRun<A, E, R>(
  run: { schedule: string; trigger: string; attempt: number; slot: string },
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.useSpan(
    `schedule ${run.schedule}`,
    {
      root: true,
      attributes: {
        [ATTR.schedule]: run.schedule,
        [ATTR.scheduleTrigger]: run.trigger,
        [ATTR.scheduleAttempt]: run.attempt,
        [ATTR.scheduleSlot]: run.slot,
      },
    },
    (span) =>
      effect.pipe(
        Effect.onExit((exit) =>
          Effect.sync(() =>
            span.attribute(
              ATTR.scheduleOutcome,
              Exit.isFailure(exit) ? "failed" : "succeeded",
            ),
          ),
        ),
        Effect.withParentSpan(span, { captureStackTrace: false }),
      ),
  );
}

/**
 * Run one delivery to a listener as a root span, `listener <name>`, so the
 * SQL, fetch calls and log lines of the delivery share its trace. It runs
 * after the request that emitted the event, so it is not a child of it.
 */
export const traceListenerDelivery = <A, E, R>(
  delivery: { listener: string; name: string; attempt: number },
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.withSpan(
    `listener ${delivery.listener}`,
    {
      root: true,
      attributes: {
        [ATTR.listener]: delivery.listener,
        [ATTR.listenerEvent]: delivery.name,
        [ATTR.listenerAttempt]: delivery.attempt,
      },
    },
    { captureStackTrace: false },
  )(effect);

/** Note on the running span which webhook delivered, its event id and what became of it. Never the body or the signature. */
export const recordWebhook = (
  name: string,
  eventId: string | undefined,
  outcome: string,
) =>
  Effect.annotateCurrentSpan({
    [ATTR.webhook]: name,
    ...(eventId === undefined ? {} : { [ATTR.webhookEventId]: eventId }),
    [ATTR.webhookOutcome]: outcome,
  });

/**
 * Count outbound requests made under a traced call as client spans, with the
 * method, host, path and status: never the query, credentials, headers or body.
 * Calling it again does nothing.
 */
export function instrumentFetch(): void {
  const original = globalThis.fetch as typeof fetch & {
    [FETCH_INSTRUMENTED]?: true;
  };
  if (original[FETCH_INSTRUMENTED]) return;
  // A Proxy keeps fetch's own properties, such as Bun's `fetch.preconnect`.
  globalThis.fetch = new Proxy(original, {
    get: (target, key) =>
      key === FETCH_INSTRUMENTED ? true : Reflect.get(target, key),
    apply(target, self, args: Parameters<typeof fetch>) {
      const [input, init] = args;
      const parent = running.getStore();
      if (!parent) return Reflect.apply(target, self, args);
      let url: URL;
      try {
        url = new URL(input instanceof Request ? input.url : String(input));
      } catch {
        return Reflect.apply(target, self, args);
      }
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      const span = brickTracer.span({
        name: truncate(`${method} ${url.host}${url.pathname}`),
        parent: Option.some(parent),
        annotations: Context.empty(),
        links: [],
        startTime: nowNanos(),
        kind: "client",
        root: false,
        sampled: true,
      });
      span.attribute(ATTR.httpMethod, method);
      span.attribute(ATTR.urlFull, truncate(`${url.origin}${url.pathname}`));
      span.attribute(ATTR.serverAddress, url.hostname);
      const fail = (error: unknown) => {
        span.end(nowNanos(), Exit.die(error));
        throw error;
      };
      let pending: Promise<Response>;
      try {
        pending = Reflect.apply(target, self, args);
      } catch (error) {
        return fail(error);
      }
      return pending.then((response) => {
        span.attribute(ATTR.httpStatus, response.status);
        span.end(nowNanos(), Exit.void);
        return response;
      }, fail);
    },
  });
}

// ANSI colors and titles, which Better Auth and the like print and a web page shows as stray characters.
// oxlint-disable no-control-regex
const ANSI =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;
// oxlint-enable no-control-regex

const render = (args: unknown[]) => {
  const text = formatWithOptions(
    { depth: 3, breakLength: 120, maxArrayLength: 50, maxStringLength: 1000 },
    ...args,
  ).replace(ANSI, "");
  return text.length > MAX_LOG_LENGTH
    ? `${text.slice(0, MAX_LOG_LENGTH)}…`
    : text;
};

/**
 * Record a line on the running span, if a recording one is running. Returns
 * whether it did. Only a dashboard collecting logs turns it on (the CLI sets
 * `GLOBAL_SYMBOL.logsCapture`).
 */
export function recordLog(level: string, args: unknown[]): boolean {
  if (
    (globalThis as Record<symbol, unknown>)[
      Symbol.for(GLOBAL_SYMBOL.logsCapture)
    ] !== true
  )
    return false;
  const span = running.getStore();
  if (!span) return false;
  span.log(level, render(args));
  return true;
}

/** Set while `logLine` prints, so the CLI's console capture does not record the line a second time. */
let printing = false;

/**
 * Record `recorded` on the running span (see `recordLog`), then `print` the
 * line: a dashboard shows it, and the terminal still prints it.
 */
export function logLine(
  level: string,
  recorded: unknown[],
  print: () => void,
): void {
  recordLog(level, recorded);
  printing = true;
  try {
    print();
  } finally {
    printing = false;
  }
}

// The CLI's console capture calls this by name; another copy of this package may have set one first, so both record.
const LOGS_RECORD = Symbol.for(GLOBAL_SYMBOL.logsRecord);
const recordBefore = (globalThis as Record<symbol, unknown>)[LOGS_RECORD] as
  | ((level: string, args: unknown[]) => boolean)
  | undefined;
(globalThis as Record<symbol, unknown>)[LOGS_RECORD] = (
  level: string,
  args: unknown[],
) =>
  (!printing && recordLog(level, args)) || recordBefore?.(level, args) === true;
