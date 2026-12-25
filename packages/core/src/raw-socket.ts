import { Cause, Effect, Exit, Result, Schema, Tracer } from "effect";
import { createLogger } from "./context";
import type { AnySchema } from "./action";
import { isRefusal } from "./errors";
import { runGuard, type AnyGuarded } from "./guard";
import { handler, type AnyHandled } from "./handler";
import { socketPath } from "./socket";
import {
  SOCKET_BUFFER_BYTES,
  SOCKET_CLOSE,
  SOCKET_MAX_BYTES,
} from "./socket-protocol";
import type { SocketRunner } from "./socket-server";
import { ATTR, SPAN } from "./client/telemetry-names";
import { startSocketSpan, type SocketSpan } from "./telemetry";

/** Frames one connection may have waiting for its handlers. */
const RAW_QUEUE_FRAMES = 1024;
/** After the drain deadline closes what is left with 1001, time for their `close` callbacks. */
const DRAIN_CLOSE_GRACE_MS = 1000;

export type RawSocketPhase = "open" | "message" | "close" | "preAuth";

/** What a frame decodes to: `schema` gives its `Type`, `parse` its return type, neither the raw frame. */
export type RawSocketMessage<
  S extends AnySchema | undefined,
  Parsed,
> = S extends AnySchema
  ? S["Type"]
  : [Parsed] extends [never]
    ? string | Uint8Array
    : Parsed;

export interface RawSocketFrame<Msg> {
  data: Msg;
}

/** The connection a raw socket callback holds. Each method is an Effect that does nothing until it runs. */
export interface RawSocket<State> {
  readonly id: string;
  /** The upgrade request. */
  readonly request: Request;
  readonly authenticated: boolean;
  /** Per-connection, mutable. */
  state: State;
  /** `false` if the frame was dropped (backpressure) or the socket is closed. */
  send(data: string | Uint8Array): Effect.Effect<boolean>;
  close(code?: number, reason?: string): Effect.Effect<void>;
  /** Ends the `preAuth` stage and cancels its deadline; `patch` is merged into `state`. */
  authenticate(patch?: Partial<State>): Effect.Effect<void>;
  /** Adds a span link, for a trace id that only arrives in a frame. */
  link(traceparent: string): Effect.Effect<void>;
}

/** Returned by `service.rawSocket()`. Sums across the apps the route is mounted in. */
export interface RawSocketHandle {
  readonly live: number;
  readonly max?: number;
}

/** What a callback returns: as declared, or once Brick has run a generator as an Effect. */
type Callback<A, Run extends boolean> = Run extends true
  ? Effect.Effect<A, unknown, any>
  : AnyHandled<A>;

/** The declaration of `service.rawSocket`. Every callback returns an Effect, or is a generator that yields them, and may need the services of the app's `layer`. */
export interface RawSocketConfig<
  Ctx,
  State,
  Msg,
  S extends AnySchema | undefined = undefined,
  Parsed = never,
  Run extends boolean = false,
> {
  readonly name: string;
  /** A static path relative to its service; default `/<kebab-name>`. */
  readonly path?: string;
  readonly description?: string;
  /** Skips the service's middleware, so the upgrade is not refused for want of an actor: use it with `preAuth`, which authenticates in-band, or with a `guard` of its own. */
  readonly public?: boolean;
  /** Upgrade gate. Runs with the context resolved from the upgrade request, after the service's middleware; failing with `Unauthorized` or `Forbidden` answers 403. */
  readonly guard?: (params: {
    ctx: Ctx;
    request: Request;
  }) => Run extends true ? Effect.Effect<void, unknown, any> : AnyGuarded;
  /** The initial per-connection `socket.state` (default `{}`). */
  readonly state?: (params: {
    ctx: Ctx;
    request: Request;
  }) => Callback<State, Run>;
  /**
   * Browser origins allowed. By default a request with an `Origin` header is
   * refused (403) and one without, as third-party servers send, is accepted.
   */
  readonly allowedOrigins?: readonly string[];
  /** Connections at once; an upgrade over the cap answers 503. */
  readonly maxConnections?: number;
  /** Per frame, default 64 KiB; over it closes 1009. */
  readonly maxPayloadBytes?: number;
  /** JSON text frames, decoded with it (invalid: 1007; binary: 1003). Not with `parse`. */
  readonly schema?: S;
  /** Decodes each frame; throwing closes 1007. Not with `schema`. */
  readonly parse?: (raw: string | Uint8Array) => Parsed;
  /**
   * Start unauthenticated: until `socket.authenticate()`, frames go only to
   * `preAuth.message`. Not authenticated within `timeoutMs` closes 1008.
   */
  readonly preAuth?: {
    readonly timeoutMs: number;
    readonly message: (
      params: RawSocketFrame<Msg> & { ctx: Ctx; socket: RawSocket<State> },
    ) => Callback<void, Run>;
  };
  readonly open?: (params: {
    ctx: Ctx;
    socket: RawSocket<State>;
  }) => Callback<void, Run>;
  readonly message: (
    params: RawSocketFrame<Msg> & { ctx: Ctx; socket: RawSocket<State> },
  ) => Callback<void, Run>;
  readonly close?: (params: {
    ctx: Ctx;
    socket: RawSocket<State>;
    code: number;
    reason: string;
  }) => Callback<void, Run>;
  /** A callback failed. Default: log it and close 1011. Succeed with `"continue"` to stay open. */
  readonly error?: (params: {
    ctx: Ctx;
    socket: RawSocket<State>;
    error: unknown;
    phase: RawSocketPhase;
  }) => Callback<void | "continue" | "close", Run>;
}

export interface RawSocketStats {
  draining: boolean;
  live: number;
  max?: number;
  routes: {
    service: string;
    name: string;
    path: string;
    live: number;
    max?: number;
  }[];
}

export interface RegisteredRawSocket {
  /** `name` and `path` only: a raw route is not described to clients. */
  readonly schema: { name: string; path?: string | undefined };
  readonly config: RawSocketConfig<any, any, any, any, any, true>;
  readonly maxPayloadBytes: number;
  readonly max?: number | undefined;
  /** One entry per app the route is mounted in. */
  readonly mounts: Set<{ live: number }>;
  readonly handle: RawSocketHandle;
  /** The frame a client sent, decoded; `undefined` when `schema` rejects it. */
  readonly decode:
    | ((value: unknown) => { value: unknown } | undefined)
    | undefined;
  resolve(request: Request): Effect.Effect<any, unknown, any>;
}

export function defineRawSocket(
  service: string,
  declared: RawSocketConfig<any, any, any, any, any>,
  resolve: (request: Request) => Effect.Effect<any, unknown, any>,
): RegisteredRawSocket {
  // A generator callback runs as `Effect.fn("<service>.<socket>.<callback>")`.
  const named = <F extends (...args: any[]) => unknown>(
    callback: string,
    fn: F,
  ) => handler(`${service}.${declared.name}.${callback}`, fn);
  const config: RawSocketConfig<any, any, any, any, any, true> = {
    ...declared,
    ...(declared.guard && { guard: named("guard", declared.guard) }),
    ...(declared.state && { state: named("state", declared.state) }),
    ...(declared.preAuth && {
      preAuth: {
        ...declared.preAuth,
        message: named("preAuth.message", declared.preAuth.message),
      },
    }),
    ...(declared.open && { open: named("open", declared.open) }),
    message: named("message", declared.message),
    ...(declared.close && { close: named("close", declared.close) }),
    ...(declared.error && { error: named("error", declared.error) }),
  } as unknown as RawSocketConfig<any, any, any, any, any, true>;
  if (
    !config.name ||
    config.name.split(".").some((part) => !/^[a-zA-Z_][\w-]*$/.test(part))
  )
    throw new Error("Invalid socket name");
  if (
    config.path !== undefined &&
    (!config.path.startsWith("/") ||
      /[?#*]/.test(config.path) ||
      config.path.split("/").some((segment) => segment.startsWith(":")))
  )
    throw new Error(
      "Socket path must be a static route (relative to its service) without a query or fragment",
    );
  if (config.schema && config.parse)
    throw new Error("A raw socket takes a schema or a parse, not both");
  const positive = (value: number | undefined, what: string) => {
    if (value !== undefined && !(Number.isInteger(value) && value > 0))
      throw new Error(`Raw socket ${what} must be a positive integer`);
  };
  positive(config.maxConnections, "maxConnections");
  positive(config.maxPayloadBytes, "maxPayloadBytes");
  if (
    config.preAuth &&
    !(config.preAuth.timeoutMs > 0 && Number.isFinite(config.preAuth.timeoutMs))
  )
    throw new Error("Raw socket preAuth.timeoutMs must be a positive number");
  const decodeJson =
    config.schema &&
    Schema.decodeUnknownOption(Schema.toCodecJson(config.schema as AnySchema));
  const mounts = new Set<{ live: number }>();
  return {
    schema: { name: config.name, path: config.path },
    config,
    maxPayloadBytes: config.maxPayloadBytes ?? SOCKET_MAX_BYTES,
    max: config.maxConnections,
    mounts,
    handle: {
      get live() {
        let live = 0;
        for (const mount of mounts) live += mount.live;
        return live;
      },
      max: config.maxConnections,
    },
    decode:
      decodeJson &&
      ((value) => {
        const decoded = decodeJson(value);
        return decoded._tag === "Some" ? { value: decoded.value } : undefined;
      }),
    resolve,
  };
}

interface RawData {
  mounted: {
    open(ws: Bun.ServerWebSocket<RawData>): void;
    message(ws: Bun.ServerWebSocket<RawData>, value: string | Buffer): void;
    close(
      ws: Bun.ServerWebSocket<RawData>,
      code: number,
      reason: string,
    ): Promise<void>;
  };
  connection: Connection;
}

interface Connection {
  socket: RawSocket<any>;
  ctx: any;
  span: SocketSpan | undefined;
  ws?: Bun.ServerWebSocket<RawData>;
  closed: boolean;
  tail: Promise<void>;
  frames: number;
  queued: number;
  messages: number;
  bytes: number;
  /** The first thing a callback failed with: it marks the span as an error. */
  failure?: { error: unknown };
  deadline?: ReturnType<typeof setTimeout>;
  /** Closes the connection now: what the Effect `socket.close` does. */
  close(code?: number, reason?: string): void;
}

/** What the mounted routes offer `app.listen` and the app. */
export interface RawSocketMount {
  /** Every route's path: they join the duplicate and conflict checks of the sockets. */
  readonly paths: readonly string[];
  /** The largest `maxPayloadBytes` of the routes, at least 64 KiB: Bun's limit is the server's. */
  readonly maxPayloadBytes: number;
  matches(request: Request): boolean;
  /** Upgrades the request, or answers why it can't be. Resolves to `undefined` once upgraded. */
  upgrade(
    request: Request,
    server: Bun.Server<any>,
  ): Promise<Response | undefined>;
  drain(timeoutMs?: number): Promise<void>;
  stats(): RawSocketStats;
  /** Forgets the app in each route's `live` count. */
  dispose(): void;
}

/** Turns a failed run into what its callbacks threw: the typed failure, else the defect. */
function thrown(cause: Cause.Cause<unknown>): unknown {
  const found = Cause.findError(cause);
  if (Result.isSuccess(found)) return found.success;
  const defect = Cause.findDefect(cause);
  return Result.isSuccess(defect) ? defect.success : Cause.squash(cause);
}

/**
 * Mounts the raw routes of the services: each answers a plain WebSocket upgrade
 * (no subprotocol, no `brick.v1`) and hands its callbacks the frames exactly as
 * the client sent them. One context is resolved at upgrade and reused for every
 * callback.
 */
export function mountRawSockets(options: {
  services: readonly {
    name: string;
    listRawSockets(): RegisteredRawSocket[];
  }[];
  prefix: string;
  run: SocketRunner;
  telemetry: boolean;
  drainTimeoutMs: number;
}): RawSocketMount {
  const { run, telemetry } = options;
  // Read on the first upgrade, so mounting does not build the app's layer.
  let tracer: Promise<Tracer.Tracer | undefined> | undefined;
  const appTracer = () =>
    (tracer ??= run(Effect.tracer).then((exit) =>
      Exit.isSuccess(exit) ? exit.value : undefined,
    ));
  const routes = options.services.flatMap((service) =>
    service.listRawSockets().map((definition) => ({
      service: service.name,
      path: socketPath(options.prefix, service.name, definition),
      definition,
      live: 0,
      pending: 0,
      connections: new Set<Connection>(),
    })),
  );
  const byPath = new Map<string, (typeof routes)[number]>();
  for (const route of routes) {
    if (byPath.has(route.path))
      throw new Error(`Brick: duplicate socket route '${route.path}'`);
    byPath.set(route.path, route);
  }
  let draining = false;
  const quiet = new Set<() => void>();
  const total = () => routes.reduce((n, r) => n + r.live + r.pending, 0);
  const settled = () => {
    if (!total()) for (const wake of quiet) wake();
  };
  /** Resolves once no connection is open or upgrading, or after `ms`. */
  const empty = (ms: number) =>
    total() === 0
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            quiet.delete(done);
            resolve();
          };
          const timer = setTimeout(done, ms);
          quiet.add(done);
        });
  let drained: Promise<void> | undefined;
  const drain = (timeoutMs = options.drainTimeoutMs) =>
    (drained ??= (async () => {
      draining = true;
      await empty(timeoutMs);
      for (const route of routes)
        for (const connection of route.connections)
          connection.close(SOCKET_CLOSE.goingAway, "Server is shutting down");
      await empty(DRAIN_CLOSE_GRACE_MS);
    })());
  const stats = (): RawSocketStats => {
    const capped = routes.length > 0 && routes.every((r) => r.definition.max);
    return {
      draining,
      live: routes.reduce((n, r) => n + r.live, 0),
      ...(capped
        ? { max: routes.reduce((n, r) => n + r.definition.max!, 0) }
        : {}),
      routes: routes.map((r) => ({
        service: r.service,
        name: r.definition.schema.name,
        path: r.path,
        live: r.live,
        ...(r.definition.max ? { max: r.definition.max } : {}),
      })),
    };
  };
  for (const route of routes) route.definition.mounts.add(route);

  const refuse = (status: number, text: string) =>
    new Response(text, {
      status,
      headers: status === 503 ? { "Retry-After": "1" } : undefined,
    });

  /** The handlers Bun calls for a connection of `route`, through `ws.data.mounted`. */
  const mountRoute = (route: (typeof routes)[number]) => {
    const { service, path, definition } = route;
    const { config } = definition;
    const name = definition.schema.name;
    const origins = config.allowedOrigins ?? [];
    const fallbackLogger = createLogger();

    const traced = <A, E, R>(
      conn: Connection,
      effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> =>
      conn.span
        ? Effect.withParentSpan(effect, conn.span.span, {
            captureStackTrace: false,
          })
        : effect;

    /** A callback failed: the `error` hook decides, and by default the connection closes with 1011. */
    const failed = async (
      conn: Connection,
      at: RawSocketPhase,
      cause: Cause.Cause<unknown>,
    ) => {
      const error = thrown(cause);
      conn.failure ??= { error };
      const logger = fallbackLogger;
      let outcome: unknown;
      try {
        if (config.error) {
          const hook = await run(
            traced(
              conn,
              config.error({
                ctx: conn.ctx,
                socket: conn.socket,
                error,
                phase: at,
              }),
            ),
          );
          if (Exit.isSuccess(hook)) outcome = hook.value;
          else if (!Cause.hasInterruptsOnly(hook.cause))
            logger.error({ error: thrown(hook.cause), service, socket: name });
        } else logger.error({ error, service, socket: name, phase: at });
      } catch (hookError) {
        logger.error({ error: hookError, service, socket: name });
      }
      if (outcome !== "continue" && at !== "close")
        conn.close(SOCKET_CLOSE.serverError, "Socket handler failed");
    };

    /** Runs `work` after the connection's earlier callbacks, in the connection's span. */
    const enqueue = (
      conn: Connection,
      phase: RawSocketPhase | (() => RawSocketPhase),
      work: () => Effect.Effect<void, unknown, any> | undefined,
      size = 0,
    ) => {
      conn.frames++;
      conn.queued += size;
      conn.tail = conn.tail.then(async () => {
        try {
          const at = typeof phase === "function" ? phase() : phase;
          // A callback that throws instead of failing is a defect, not a broken queue.
          const exit = await run(
            traced(
              conn,
              Effect.suspend(() => work() ?? Effect.void),
            ),
          );
          if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause))
            await failed(conn, at, exit.cause);
        } finally {
          conn.frames--;
          conn.queued -= size;
        }
      });
    };

    /** The frame as `message` gets it, or the close it earns. */
    const decode = (raw: string | Uint8Array) => {
      if (config.parse) return { data: config.parse(raw) };
      if (!definition.decode) return { data: raw };
      if (typeof raw !== "string")
        return {
          close: SOCKET_CLOSE.unsupportedData,
          reason: "Only JSON text is supported",
        };
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        return { close: SOCKET_CLOSE.invalidPayload, reason: "Invalid JSON" };
      }
      const decoded = definition.decode(json);
      return decoded
        ? { data: decoded.value }
        : { close: SOCKET_CLOSE.invalidPayload, reason: "Invalid message" };
    };

    const receive = (conn: Connection, raw: string | Uint8Array) => {
      if (conn.closed) return;
      const { socket } = conn;
      const size =
        typeof raw === "string" ? Buffer.byteLength(raw) : raw.byteLength;
      conn.messages++;
      conn.bytes += size;
      if (size > definition.maxPayloadBytes)
        return conn.close(SOCKET_CLOSE.tooLarge, "Message too large");
      if (
        conn.frames >= RAW_QUEUE_FRAMES ||
        conn.queued + size >
          Math.max(SOCKET_BUFFER_BYTES, definition.maxPayloadBytes)
      )
        return conn.close(SOCKET_CLOSE.tryAgainLater, "Socket queue full");
      let decoded: ReturnType<typeof decode>;
      try {
        decoded = decode(raw);
      } catch {
        return conn.close(SOCKET_CLOSE.invalidPayload, "Invalid message");
      }
      if ("close" in decoded) return conn.close(decoded.close, decoded.reason);
      const early = () =>
        config.preAuth && !socket.authenticated ? "preAuth" : "message";
      enqueue(
        conn,
        early,
        () => {
          if (conn.ws!.readyState !== 1) return;
          const frame = { data: decoded.data, ctx: conn.ctx, socket };
          return early() === "preAuth"
            ? config.preAuth!.message(frame)
            : config.message(frame);
        },
        size,
      );
    };

    /** Gives up a slot taken at upgrade that never became a connection. */
    const abandon = (conn: Connection, status: number) => {
      route.pending--;
      conn.span?.end({ [ATTR.httpStatus]: status }, conn.failure?.error);
      settled();
    };

    const handlers: RawData["mounted"] = {
      open(ws) {
        const conn = ws.data.connection;
        conn.ws = ws;
        route.pending--;
        route.live++;
        route.connections.add(conn);
        if (config.preAuth)
          conn.deadline = setTimeout(
            () => conn.close(SOCKET_CLOSE.policy, "Authentication timeout"),
            config.preAuth.timeoutMs,
          );
        if (config.open)
          enqueue(conn, "open", () =>
            config.open!({ ctx: conn.ctx, socket: conn.socket }),
          );
      },
      message(ws, value) {
        receive(ws.data.connection, value);
      },
      async close(ws, code, reason) {
        const conn = ws.data.connection;
        if (conn.closed) return;
        conn.closed = true;
        clearTimeout(conn.deadline);
        if (config.close)
          enqueue(conn, "close", () =>
            config.close!({
              ctx: conn.ctx,
              socket: conn.socket,
              code,
              reason,
            }),
          );
        await conn.tail;
        conn.span?.end(
          {
            [ATTR.httpStatus]: 101,
            [ATTR.socketMessages]: conn.messages,
            [ATTR.socketBytes]: conn.bytes,
            [ATTR.socketCloseCode]: code,
          },
          conn.failure?.error,
        );
        route.connections.delete(conn);
        route.live--;
        settled();
      },
    };

    return async (request: Request, server: Bun.Server<any>) => {
      if (draining) return refuse(503, "Server is shutting down");
      const origin = request.headers.get("origin");
      if (origin && !origins.includes(origin))
        return refuse(403, "Socket origin refused");
      if (
        definition.max !== undefined &&
        route.live + route.pending >= definition.max
      )
        return refuse(503, "Too many connections");
      route.pending++;
      const id = crypto.randomUUID();
      const span = telemetry
        ? startSocketSpan(
            `${SPAN.socketPrefix}${service}.${name}`,
            request,
            {
              [ATTR.httpRoute]: path,
              [ATTR.service]: service,
              [ATTR.socketName]: name,
              [ATTR.socketId]: id,
            },
            await appTracer(),
          )
        : undefined;
      const conn: Connection = {
        ctx: undefined,
        span,
        closed: false,
        tail: Promise.resolve(),
        frames: 0,
        queued: 0,
        messages: 0,
        bytes: 0,
        socket: undefined as never,
        close: (code = SOCKET_CLOSE.normal, reason = "") =>
          conn.ws?.close(code, reason),
      };
      let authenticated = !config.preAuth;
      const socket: RawSocket<any> = {
        id,
        request,
        get authenticated() {
          return authenticated;
        },
        state: undefined,
        send: (data) =>
          Effect.sync(() => !conn.closed && (conn.ws?.send(data) ?? 0) !== 0),
        close: (code, reason) => Effect.sync(() => conn.close(code, reason)),
        authenticate: (patch) =>
          Effect.sync(() => {
            authenticated = true;
            clearTimeout(conn.deadline);
            if (patch) Object.assign(socket.state, patch);
          }),
        link: (traceparent) => Effect.sync(() => span?.link(traceparent)),
      };
      conn.socket = socket;
      const upgrading = Effect.gen(function* () {
        conn.ctx = yield* definition.resolve(request);
        if (config.guard)
          yield* runGuard(
            `Service "${service}" socket '${name}'`,
            config.guard({ ctx: conn.ctx, request }),
          );
        socket.state =
          (config.state
            ? yield* config.state({ ctx: conn.ctx, request })
            : undefined) ?? {};
        return draining ? 503 : undefined;
      }).pipe(
        // A refusal of the middleware or the guard, whichever error class it declared with a 401 or 403, answers 403.
        Effect.catchIf(isRefusal, () =>
          Effect.succeed(403 as number | undefined),
        ),
      );
      const exit = await run(traced(conn, upgrading));
      let status: number | undefined;
      if (Exit.isSuccess(exit)) status = exit.value;
      else {
        const error = thrown(exit.cause);
        conn.failure = { error };
        fallbackLogger.error({ error, service, socket: name });
        status = 500;
      }
      if (status === undefined)
        try {
          status = (server as Bun.Server<RawData>).upgrade(request, {
            data: { mounted: handlers, connection: conn },
          })
            ? undefined
            : 400;
        } catch {
          status = 400;
        }
      if (status !== undefined) {
        abandon(conn, status);
        return refuse(
          status,
          status === 403
            ? "Socket connection refused"
            : status === 503
              ? "Server is shutting down"
              : status === 400
                ? "Socket upgrade failed"
                : "Socket connection failed",
        );
      }
      return undefined;
    };
  };

  const upgrades = new Map(routes.map((route) => [route, mountRoute(route)]));
  const find = (request: Request) =>
    request.method === "GET" &&
    request.headers.get("upgrade")?.toLowerCase() === "websocket"
      ? byPath.get(new URL(request.url).pathname)
      : undefined;
  return {
    paths: [...byPath.keys()],
    maxPayloadBytes: Math.max(
      SOCKET_MAX_BYTES,
      ...routes.map(({ definition }) => definition.maxPayloadBytes),
    ),
    matches: (request) => find(request) !== undefined,
    upgrade: (request, server) =>
      upgrades.get(find(request)!)!(request, server),
    drain,
    stats,
    dispose() {
      for (const route of routes) route.definition.mounts.delete(route);
    },
  };
}
