import type { Elysia } from "elysia";
import type { Static, TSchema } from "@sinclair/typebox";
import { getCompiledCheck } from "./typebox";
import {
  SOCKET_BUFFER_BYTES,
  SOCKET_CLOSE,
  SOCKET_MAX_BYTES,
} from "./client/protocol";
import { ATTR, SPAN } from "./client/telemetry-names";
import { startSocketSpan, type SocketSpan } from "./telemetry";

/** Frames one connection may have waiting for its handlers. */
const RAW_QUEUE_FRAMES = 1024;
/** After the drain deadline closes what is left with 1001, time for their `close` callbacks. */
const DRAIN_CLOSE_GRACE_MS = 1000;

export type RawSocketPhase = "open" | "message" | "close" | "preAuth";

/** What a frame decodes to: `schema` gives its static type, `parse` its return type, neither the raw frame. */
export type RawSocketMessage<
  Schema extends TSchema | undefined,
  Parsed,
> = Schema extends TSchema
  ? Static<Schema>
  : [Parsed] extends [never]
    ? string | Uint8Array
    : Parsed;

export interface RawSocketFrame<Msg> {
  data: Msg;
}

export interface RawSocket<State> {
  readonly id: string;
  /** The upgrade request. */
  readonly request: Request;
  readonly authenticated: boolean;
  state: State;
  /** `false` if the frame was dropped (backpressure) or the socket is closed. */
  send(data: string | Uint8Array): boolean;
  close(code?: number, reason?: string): void;
  /** Ends the `preAuth` stage and cancels its deadline; `patch` is merged into `state`. */
  authenticate(patch?: Partial<State>): void;
  /** Adds a span link, for a trace id that only arrives in a frame. */
  link(traceparent: string): void;
}

/** Returned by `service.rawSocket()`. Sums across the apps the route is mounted in. */
export interface RawSocketHandle {
  readonly live: number;
  readonly max?: number;
}

export interface RawSocketConfig<
  Ctx,
  State,
  Msg,
  Schema extends TSchema | undefined = undefined,
  Parsed = never,
> {
  name: string;
  /** A static path relative to its service; default `/<kebab-name>`. */
  path?: string;
  description?: string;
  /** Upgrade gate. Runs with the context resolved from the upgrade request; `false` answers 403. */
  authorize?(params: {
    ctx: Ctx;
    request: Request;
  }): boolean | Promise<boolean>;
  /** The initial per-connection `socket.state` (default `{}`). */
  state?(params: { ctx: Ctx; request: Request }): State | Promise<State>;
  /**
   * Browser origins allowed. By default a request with an `Origin` header is
   * refused (403) and one without, as third-party servers send, is accepted.
   */
  allowedOrigins?: readonly string[];
  /** Connections at once; an upgrade over the cap answers 503. */
  maxConnections?: number;
  /** Per frame, default 64 KiB; over it closes 1009. */
  maxPayloadBytes?: number;
  /** JSON text frames, checked against it (invalid: 1007; binary: 1003). Not with `parse`. */
  schema?: Schema;
  /** Decodes each frame; throwing closes 1007. Not with `schema`. */
  parse?(raw: string | Uint8Array): Parsed;
  /**
   * Start unauthenticated: until `socket.authenticate()`, frames go only to
   * `preAuth.message`. Not authenticated within `timeoutMs` closes 1008.
   */
  preAuth?: {
    timeoutMs: number;
    message(
      params: RawSocketFrame<Msg> & { ctx: Ctx; socket: RawSocket<State> },
    ): void | Promise<void>;
  };
  open?(params: { ctx: Ctx; socket: RawSocket<State> }): void | Promise<void>;
  message(
    params: RawSocketFrame<Msg> & { ctx: Ctx; socket: RawSocket<State> },
  ): void | Promise<void>;
  close?(params: {
    ctx: Ctx;
    socket: RawSocket<State>;
    code: number;
    reason: string;
  }): void | Promise<void>;
  /** A callback threw. Default: log with `ctx.logger` and close 1011. Return `"continue"` to stay open. */
  error?(params: {
    ctx: Ctx;
    socket: RawSocket<State>;
    error: unknown;
    phase: RawSocketPhase;
  }): void | "continue" | "close";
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
  schema: { name: string; path?: string };
  config: RawSocketConfig<any, any, any, any, any>;
  maxPayloadBytes: number;
  max?: number;
  /** One entry per app the route is mounted in. */
  mounts: Set<{ live: number }>;
  handle: RawSocketHandle;
  resolve(request: Request): Promise<any>;
  /** The deps of the plugin that declared the route, when one did. */
  deps?: Readonly<Record<string, unknown>>;
}

export function defineRawSocket(
  config: RawSocketConfig<any, any, any, any, any>,
  resolve: (request: Request) => Promise<any>,
): RegisteredRawSocket {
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
  if (config.schema) getCompiledCheck(config.schema);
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
    resolve,
  };
}

interface Peer {
  send(data: string | Uint8Array): number;
  close(code?: number, reason?: string): void;
  readonly readyState: number;
  data: { message?: unknown };
}

interface Connection {
  socket: RawSocket<any>;
  ctx: any;
  span: SocketSpan;
  ws?: Peer;
  closed: boolean;
  tail: Promise<void>;
  frames: number;
  queued: number;
  messages: number;
  bytes: number;
  deadline?: ReturnType<typeof setTimeout>;
}

const noSpan: SocketSpan = {
  run: (fn) => fn(),
  link() {},
  fail() {},
  end() {},
};

/**
 * Mounts raw routes: each answers a plain WebSocket upgrade (no subprotocol,
 * no `brick.v1`) and hands its callbacks the frames exactly as the client sent
 * them. One context is resolved at upgrade and reused for every callback.
 */
export function mountRawSockets(
  app: Elysia,
  sockets: { service: string; path: string; definition: RegisteredRawSocket }[],
  options: { telemetry: boolean; drainTimeoutMs: number },
): {
  drain(timeoutMs?: number): Promise<void>;
  stats(): RawSocketStats;
} {
  const routes = sockets.map((socket) => ({
    ...socket,
    live: 0,
    pending: 0,
    connections: new Set<Connection>(),
  }));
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
        for (const { socket } of route.connections)
          socket.close(SOCKET_CLOSE.goingAway, "Server is shutting down");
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

  for (const route of routes) {
    const { service, path, definition } = route;
    const config = definition.config;
    const name = definition.schema.name;
    const origins = definition.config.allowedOrigins ?? [];
    definition.mounts.add(route);
    app.onStop(() => {
      definition.mounts.delete(route);
    });
    const sessions = new WeakMap<Request, Connection>();

    const enqueue = (
      conn: Connection,
      phase: RawSocketPhase | (() => RawSocketPhase),
      work: () => void | Promise<void>,
      size = 0,
    ) => {
      conn.frames++;
      conn.queued += size;
      conn.tail = conn.tail.then(() =>
        conn.span.run(async () => {
          const at = typeof phase === "function" ? phase() : phase;
          try {
            await work();
          } catch (error) {
            conn.span.fail(error);
            let outcome: unknown;
            try {
              if (config.error)
                outcome = config.error({
                  ctx: conn.ctx,
                  socket: conn.socket,
                  error,
                  phase: at,
                });
              else
                conn.ctx.logger.error({
                  error,
                  service,
                  socket: name,
                  phase: at,
                });
            } catch (hookError) {
              conn.ctx.logger.error({
                error: hookError,
                service,
                socket: name,
              });
            }
            if (outcome !== "continue" && at !== "close")
              conn.socket.close(
                SOCKET_CLOSE.serverError,
                "Socket handler failed",
              );
          } finally {
            conn.frames--;
            conn.queued -= size;
          }
        }),
      );
    };

    /** Gives up a slot taken at upgrade that never became a connection. */
    const abandon = (conn: Connection, status: number) => {
      route.pending--;
      conn.span.end({ [ATTR.httpStatus]: status });
      settled();
    };
    const refuse = (status: number, text: string) =>
      new Response(text, {
        status,
        headers: status === 503 ? { "Retry-After": "1" } : undefined,
      });

    const decode = (raw: string | Uint8Array) => {
      if (config.parse) return { data: config.parse(raw) };
      if (!config.schema) return { data: raw };
      if (typeof raw !== "string")
        return {
          close: SOCKET_CLOSE.unsupportedData,
          reason: "Only JSON text is supported",
        };
      let data: unknown;
      try {
        data = JSON.parse(raw);
      } catch {
        return { close: SOCKET_CLOSE.invalidPayload, reason: "Invalid JSON" };
      }
      return getCompiledCheck(config.schema).Check(data)
        ? { data }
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
        return socket.close(SOCKET_CLOSE.tooLarge, "Message too large");
      if (
        conn.frames >= RAW_QUEUE_FRAMES ||
        conn.queued + size >
          Math.max(SOCKET_BUFFER_BYTES, definition.maxPayloadBytes)
      )
        return socket.close(SOCKET_CLOSE.tryAgainLater, "Socket queue full");
      let decoded: ReturnType<typeof decode>;
      try {
        decoded = decode(raw);
      } catch {
        return socket.close(SOCKET_CLOSE.invalidPayload, "Invalid message");
      }
      if ("close" in decoded)
        return socket.close(decoded.close, decoded.reason);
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

    app.ws(path, {
      async beforeHandle({ request }: { request: Request }) {
        if (sessions.has(request)) return;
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
        const span = options.telemetry
          ? startSocketSpan(`${SPAN.socketPrefix}${service}.${name}`, request, {
              [ATTR.httpRoute]: path,
              [ATTR.service]: service,
              [ATTR.socketName]: name,
              [ATTR.socketId]: id,
            })
          : noSpan;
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
        };
        let authenticated = !config.preAuth;
        const socket: RawSocket<any> = {
          id,
          request,
          get authenticated() {
            return authenticated;
          },
          state: undefined,
          send: (data) => !conn.closed && (conn.ws?.send(data) ?? 0) !== 0,
          close: (code = SOCKET_CLOSE.normal, reason = "") =>
            conn.ws?.close(code, reason),
          authenticate(patch) {
            authenticated = true;
            clearTimeout(conn.deadline);
            if (patch) Object.assign(socket.state, patch);
          },
          link: (traceparent) => span.link(traceparent),
        };
        conn.socket = socket;
        const status = await span.run(async () => {
          try {
            conn.ctx = await definition.resolve(request);
            if (
              config.authorize &&
              !(await config.authorize({ ctx: conn.ctx, request }))
            )
              return 403;
            socket.state =
              (await config.state?.({ ctx: conn.ctx, request })) ?? {};
            return draining ? 503 : undefined;
          } catch (error) {
            span.fail(error);
            (conn.ctx?.logger ?? console).error({
              error,
              service,
              socket: name,
            });
            return 500;
          }
        });
        if (status !== undefined) {
          abandon(conn, status);
          return refuse(
            status,
            status === 403
              ? "Socket connection refused"
              : status === 503
                ? "Server is shutting down"
                : "Socket connection failed",
          );
        }
        sessions.set(request, conn);
      },
      // The upgrade did not happen: nothing else tells us to give the slot back.
      mapResponse({ request }: { request: Request }) {
        const conn = sessions.get(request);
        if (conn && !conn.ws) {
          sessions.delete(request);
          abandon(conn, 400);
        }
      },
      open(ws: { request: Request; raw: Peer }) {
        const conn = sessions.get(ws.request);
        if (!conn) {
          ws.raw.close(SOCKET_CLOSE.serverError, "Missing socket session");
          return;
        }
        conn.ws = ws.raw;
        route.pending--;
        route.live++;
        route.connections.add(conn);
        // Elysia would hand the frames to its own message hook parsed (`"123"` becomes a number). This sees Bun's string or Buffer, before any await.
        ws.raw.data.message = (_elysia: unknown, raw: string | Uint8Array) =>
          receive(conn, raw);
        if (config.preAuth)
          conn.deadline = setTimeout(
            () =>
              conn.socket.close(SOCKET_CLOSE.policy, "Authentication timeout"),
            config.preAuth.timeoutMs,
          );
        if (config.open)
          enqueue(conn, "open", () =>
            config.open!({ ctx: conn.ctx, socket: conn.socket }),
          );
      },
      message() {},
      async close(ws: { request: Request }, code = 1006, reason = "") {
        const conn = sessions.get(ws.request);
        if (!conn) return;
        sessions.delete(ws.request);
        if (!conn.ws) return abandon(conn, 400);
        conn.closed = true;
        clearTimeout(conn.deadline);
        if (config.close)
          enqueue(conn, "close", () =>
            config.close!({ ctx: conn.ctx, socket: conn.socket, code, reason }),
          );
        await conn.tail;
        conn.span.end({
          [ATTR.httpStatus]: 101,
          [ATTR.socketMessages]: conn.messages,
          [ATTR.socketBytes]: conn.bytes,
          [ATTR.socketCloseCode]: code,
        });
        route.connections.delete(conn);
        route.live--;
        settled();
      },
    } as never);
  }
  return { drain, stats };
}
