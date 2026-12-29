import { asRun } from "./told";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Cause, Effect, ErrorReporter, Exit, Result } from "effect";
import { publicOrigin } from "./cors";
import { failureOfCause, isDeclaredOrStandard, toWireError } from "./errors";
import type { AnyService } from "./service";
import type { RawSocketMount } from "./raw-socket";
import { SocketDenied, socketPath } from "./socket";
import {
  SOCKET_BUFFER_BYTES,
  SOCKET_BUFFER_MESSAGES,
  SOCKET_CLOSE,
  SOCKET_CONTROL,
  SOCKET_MAX_BYTES,
  SOCKET_PROTOCOL,
  SOCKET_REASON_BYTES,
  SOCKET_REFUSED_PROTOCOL,
  SOCKET_SIGNATURE_LENGTH,
  SOCKET_TOKEN_PROTOCOL,
  byteLength,
  compareSocketSeq,
  encodeFrame,
  isSocketEnvelope,
  isSocketRoom,
  isSocketSeq,
  replayFrame,
  signSeq,
  splitSeq,
} from "./client/protocol";
import type {
  RegisteredSocket,
  SocketBroker,
  SocketBrokerMessage,
  SocketDelivered,
  SocketSession,
  SocketWire,
} from "./socket-types";
import { interruptAsFailure, type TellFailure } from "./failures";

/** `Brick.App({ sockets })`. */
export interface SocketsOptions {
  /** Carries emits and kicks between processes (default: `localBroker()`, this process only). */
  broker?: SocketBroker;
  /** Signs replay sequences, so they hold across processes and restarts (default: random per process). */
  secret?: string;
}

/** Runs an Effect in the app's runtime. */
export type SocketRunner = <A, E>(
  effect: Effect.Effect<A, E, any>,
) => Promise<Exit.Exit<A, E>>;

/** What a broker may deliver late. */
type Late = Exclude<SocketDelivered, { type: "kick" }>;

interface Connection {
  ws: Bun.ServerWebSocket<SocketData>;
  session: SocketSession;
  wire: SocketWire;
  tail: Promise<void>;
  pending: number;
  bytes: number;
  closed: boolean;
  /** Every room topic the connection is in. */
  rooms: Set<string>;
  /** The room names it was in when it closed, which `socket.rooms` keeps reporting. */
  finalRooms?: ReadonlySet<string>;
  /** The topics the client joined, which it may leave. */
  requested: Set<string>;
  /** What arrives for a replay room before the position the connection joins it at is known; sent after that. */
  joining: Map<string, Late[]>;
  /** Where the connection joined a replay room, until the first message after it: a broker that catches up delivers those before it too. */
  from: Map<string, string>;
}

/** What Bun keeps with a connection. `mounted` is the route that owns it, a Brick socket or a raw one. */
interface SocketData {
  mounted: {
    open(ws: any): void | Promise<void>;
    message(ws: any, value: string | Buffer): void;
    close(ws: any, code: number, reason: string): Promise<void>;
  };
  /** Absent on a refused connection. */
  session?: SocketSession;
  connection?: Connection;
}

/**
 * Accepts a refused connection only to close it with the reason, which a
 * browser cannot read from an HTTP answer. It has no session, so nothing of the
 * app runs for it. Bun drops it if the client does not finish the close.
 */
function upgradeRefused(
  request: Request,
  server: Bun.Server<SocketData>,
  { status, code }: NonNullable<SocketDenied["refusal"]>,
): boolean {
  const [close, standard] =
    status === 401
      ? [SOCKET_CLOSE.unauthorized, "UNAUTHORIZED"]
      : [SOCKET_CLOSE.forbidden, "FORBIDDEN"];
  const refusal = {
    code: close,
    reason: byteLength(code) <= SOCKET_REASON_BYTES ? code : standard,
  };
  const options = {
    data: {
      mounted: {
        open: (ws: Bun.ServerWebSocket) =>
          ws.close(refusal.code, refusal.reason),
        message() {},
        async close() {},
      },
    },
    headers: { "Sec-WebSocket-Protocol": SOCKET_REFUSED_PROTOCOL },
    // For a `HostSocketServer`; Bun does not read it.
    refusal,
  };
  return server.upgrade(request, options);
}

/** Carries a failed run to the place that decides what it means for the connection. */
class Failed {
  constructor(readonly cause: Cause.Cause<unknown>) {}
}

const protocols = (request: Request) =>
  (request.headers.get("sec-websocket-protocol") ?? "")
    .split(",")
    .map((protocol) => protocol.trim())
    .filter(Boolean);

/** Moves a `brick.token.<token>` subprotocol into `Authorization: Bearer` for the context resolver. */
function tokenRequest(request: Request): Request {
  const offered = protocols(request);
  const token = offered
    .find((protocol) => protocol.startsWith(SOCKET_TOKEN_PROTOCOL))
    ?.slice(SOCKET_TOKEN_PROTOCOL.length);
  if (!token) return request;
  const headers = new Headers(request.headers);
  headers.set("authorization", `Bearer ${token}`);
  const rest = offered.filter(
    (protocol) => !protocol.startsWith(SOCKET_TOKEN_PROTOCOL),
  );
  if (rest.length) headers.set("sec-websocket-protocol", rest.join(", "));
  else headers.delete("sec-websocket-protocol");
  return new Request(request.url, { method: request.method, headers });
}

/** What `app.listen` serves sockets with: a check and an upgrade for the `fetch` handler, and the `websocket` handler. */
export interface SocketMount {
  /** Whether `request` asks to upgrade to one of the app's sockets. */
  matches(request: Request): boolean;
  /** Upgrades the request, or answers why it can't be. Resolves to `undefined` once upgraded, as `Bun.serve` requires. */
  upgrade(
    request: Request,
    server: Bun.Server<any>,
  ): Promise<Response | undefined>;
  readonly websocket: Bun.WebSocketHandler<SocketData>;
  dispose(): Promise<void>;
}

/**
 * Mounts the sockets of the services: validates their routes, registers the
 * broker with them, and builds the `Bun.serve` handlers that speak the
 * `brick.v1` protocol.
 *
 * `raw` brings the raw routes in: they share the route checks, the `websocket`
 * config and the close tracking, and are upgraded by the same `fetch`.
 *
 * @throws When two sockets share a route, a socket shares one with an action,
 * or a socket has replay and the broker has no history.
 */
export function mountSockets(options: {
  services: readonly AnyService[];
  prefix: string;
  routes: readonly { method: string; path: string }[];
  run: SocketRunner;
  tell: TellFailure;
  /** The broker of the app: that of `sockets`, or its own local one. */
  broker: SocketBroker;
  sockets?: SocketsOptions | undefined;
  raw?: RawSocketMount | undefined;
}): SocketMount | undefined {
  const { services, prefix, routes, run, broker } = options;
  const { secret } = options.sockets ?? {};
  if (secret === "") throw new Error("Brick: sockets.secret can't be empty");
  const sockets = services.flatMap((service) =>
    service.listSockets().map((definition) => ({
      service: service.name,
      path: socketPath(prefix, service.name, definition),
      definition,
    })),
  );
  const { raw } = options;
  if (!sockets.length && !raw?.paths.length && !options.sockets)
    return undefined;
  const taken = new Set<string>();
  for (const path of [
    ...sockets.map((socket) => socket.path),
    ...(raw?.paths ?? []),
  ]) {
    if (taken.has(path))
      throw new Error(`Brick: duplicate socket route '${path}'`);
    taken.add(path);
  }
  for (const { method, path } of routes)
    if (method === "GET" && taken.has(path))
      throw new Error(
        `Brick: route '${method} ${path}' conflicts with a socket`,
      );
  if (
    sockets.some(({ definition }) => definition.replay) &&
    !(broker.head && broker.history)
  )
    throw new Error("Brick: the socket broker does not support replay");
  // A sequence is signed for its room, so a client resumes only a room it was sent that sequence in.
  // Made at the first use: a Worker may not draw random bytes while its module loads, where an app is defined.
  let key: string | Buffer | undefined = secret;
  const signature = (topic: string, seq: string) =>
    createHmac("sha256", (key ??= randomBytes(32)))
      .update(`${topic}\n${seq}`)
      .digest("base64url")
      .slice(0, SOCKET_SIGNATURE_LENGTH);
  const sign = (topic: string, seq: string) =>
    signSeq(seq, signature(topic, seq));
  const verify = (topic: string, signed: string) => {
    const [seq, sig] = splitSeq(signed);
    return timingSafeEqual(Buffer.from(sig), Buffer.from(signature(topic, seq)))
      ? seq
      : undefined;
  };
  for (const { definition } of sockets) definition.brokers.add(broker);

  let server: Bun.Server<SocketData> | undefined;
  const closing = new Set<Promise<void>>();
  const mounted = sockets.map((socket) => ({
    path: socket.path,
    socket: mountSocket(
      socket,
      broker,
      run,
      () => server,
      sign,
      verify,
      options.tell,
    ),
  }));
  const byPath = new Map(mounted.map(({ path, socket }) => [path, socket]));
  const find = (request: Request) =>
    request.method === "GET" &&
    request.headers.get("upgrade")?.toLowerCase() === "websocket"
      ? byPath.get(new URL(request.url).pathname)
      : undefined;
  return {
    matches: (request) =>
      find(request) !== undefined || raw?.matches(request) === true,
    async upgrade(request, bun) {
      server = bun;
      const brickSocket = find(request);
      return brickSocket
        ? brickSocket.upgrade(request, bun)
        : raw!.upgrade(request, bun);
    },
    websocket: {
      // Bun has one limit for the server; each route enforces its own.
      maxPayloadLength: Math.max(SOCKET_MAX_BYTES, raw?.maxPayloadBytes ?? 0),
      backpressureLimit: SOCKET_BUFFER_BYTES,
      closeOnBackpressureLimit: true,
      open: (ws) => ws.data.mounted.open(ws),
      message: (ws, value) => ws.data.mounted.message(ws, value),
      close(ws, code, reason) {
        const closed = ws.data.mounted.close(ws, code, reason);
        closing.add(closed);
        void closed.finally(() => closing.delete(closed));
      },
    },
    async dispose() {
      // The `close` hooks of connections the server just dropped finish before the runtime goes.
      await Promise.all(closing);
      raw?.dispose();
      for (const { definition } of sockets) definition.brokers.delete(broker);
      await broker.close?.();
    },
  };
}

interface MountedSocket {
  upgrade(
    request: Request,
    server: Bun.Server<SocketData>,
  ): Promise<Response | undefined>;
  open(ws: Bun.ServerWebSocket<SocketData>): Promise<void>;
  message(ws: Bun.ServerWebSocket<SocketData>, value: string | Buffer): void;
  close(
    ws: Bun.ServerWebSocket<SocketData>,
    code: number,
    reason: string,
  ): Promise<void>;
}

/** Each connection owns its queue and session. */
function mountSocket(
  { service, definition }: { service: string; definition: RegisteredSocket },
  broker: SocketBroker,
  run: SocketRunner,
  getServer: () => Bun.Server<SocketData> | undefined,
  sign: (topic: string, seq: string) => string,
  verify: (topic: string, signed: string) => string | undefined,
  tell: TellFailure,
): MountedSocket {
  const where = `[Brick socket ${service}.${definition.schema.name}]`;
  const holders = new Map<
    string,
    { connections: Set<Connection>; unsubscribe: () => void }
  >();
  const roomOf = (topic: string) => topic.slice(definition.topicPrefix.length);
  const control = (
    ws: Bun.ServerWebSocket<SocketData>,
    event: string,
    data: unknown,
  ) => {
    if (ws.readyState === 1) ws.send(encodeFrame(event, data));
  };
  const attempt = async <A>(effect: Effect.Effect<A, unknown, any>) => {
    const exit = await run(asRun(effect));
    if (Exit.isSuccess(exit)) return exit.value;
    throw new Failed(exit.cause);
  };
  /** The declared or core failure of a run, else the typed failure, else what was thrown. */
  const failureOf = (error: unknown) => {
    if (!(error instanceof Failed)) return error;
    const known = failureOfCause(error.cause);
    if (known) return known;
    const found = Cause.findError(error.cause);
    return Result.isSuccess(found) ? found.success : error;
  };
  /** Logs and reports what no client is told of. */
  const told = (error: unknown, during = "") =>
    tell(
      `${where}${during}`,
      interruptAsFailure(
        error instanceof Failed ? error.cause : Cause.die(error),
      ),
      { place: "socket", service, name: definition.schema.name },
    );
  /** Joins a room; resolves once the broker delivers its messages here. With replay they are held in `joining` until `receiveFrom`. */
  const enter = async (connection: Connection, topic: string) => {
    if (connection.rooms.has(topic)) return;
    connection.rooms.add(topic);
    if (definition.replay) connection.joining.set(topic, []);
    else connection.ws.subscribe(topic);
    let holder = holders.get(topic);
    if (!holder) {
      holder = { connections: new Set(), unsubscribe: () => {} };
      holders.set(topic, holder);
      holder.unsubscribe = broker.subscribe(topic, deliver, definition.replay);
    }
    holder.connections.add(connection);
    await broker.ready?.(topic).catch(() => {});
  };
  const leave = (connection: Connection, topic: string) => {
    if (!connection.rooms.delete(topic)) return;
    connection.requested.delete(topic);
    connection.joining.delete(topic);
    connection.from.delete(topic);
    if (connection.ws.readyState === 1) connection.ws.unsubscribe(topic);
    const holder = holders.get(topic);
    if (!holder?.connections.delete(connection) || holder.connections.size)
      return;
    holders.delete(topic);
    holder.unsubscribe();
  };
  /** Puts the connection in a room of the server's choice, from where the room is now. */
  const assign = async (connection: Connection, topic: string) => {
    const entered = enter(connection, topic);
    const joining = connection.joining.get(topic);
    if (!joining) return entered;
    const [seq] = await Promise.all([broker.head!(topic), entered]);
    // Unless it left meanwhile.
    if (connection.joining.get(topic) !== joining) return;
    // Ahead of its messages: a client that knows where the room was can tell a gap, also when nothing came.
    control(connection.ws, SOCKET_CONTROL.join, {
      room: roomOf(topic),
      ok: true,
      seq: sign(topic, seq),
      assigned: true,
    });
    receiveFrom(connection, topic, seq);
  };
  const frameOf = (message: SocketBrokerMessage & { type: "emit" }) =>
    message.seq === undefined
      ? message.frame
      : replayFrame(
          message.frame,
          roomOf(message.topic),
          sign(message.topic, message.seq),
        );
  const tellGap = (connection: Connection, topic: string, seq: string) =>
    control(connection.ws, SOCKET_CONTROL.gap, {
      room: roomOf(topic),
      seq: sign(topic, seq),
    });
  const give = (connection: Connection, message: Late) => {
    if (message.type === "gap") tellGap(connection, message.topic, message.seq);
    else connection.ws.send(frameOf(message));
  };
  /** Whether `message` came after the position `from` of its room. */
  const isAfter = ({ seq }: Late, from: string) =>
    seq === undefined || compareSocketSeq(seq, from) > 0;
  /** The connection has all of a replay room up to `from`: it gets what was held for it after that, and then what comes. */
  const receiveFrom = (connection: Connection, topic: string, from: string) => {
    for (const message of connection.joining.get(topic) ?? [])
      if (isAfter(message, from)) {
        give(connection, message);
        from = message.seq ?? from;
      }
    connection.joining.delete(topic);
    connection.from.set(topic, from);
  };
  const deliver = (message: SocketDelivered) => {
    if (message.type !== "kick") {
      if (message.type === "emit")
        getServer()?.publish(message.topic, frameOf(message));
      const { topic } = message;
      for (const connection of holders.get(topic)?.connections ?? []) {
        const joining = connection.joining.get(topic);
        const from = connection.from.get(topic);
        if (joining) joining.push(message);
        else if (from === undefined) {
          // The publish reached it.
          if (message.type === "gap") give(connection, message);
        } else if (isAfter(message, from)) {
          // A room's messages come in order, so the ones that follow are after it too.
          connection.from.delete(topic);
          connection.ws.subscribe(topic);
          give(connection, message);
        }
      }
      return;
    }
    for (const connection of holders.get(message.topic)?.connections ?? []) {
      if (message.also && !connection.rooms.has(message.also)) continue;
      leave(connection, message.topic);
      control(connection.ws, SOCKET_CONTROL.left, {
        room: roomOf(message.topic),
        ...(message.reason !== undefined ? { reason: message.reason } : {}),
      });
      // Behind what the connection sent, so a join that follows a kick runs after its leave. It runs even once the connection closed: the app's leave undoes what its join recorded.
      const { leave: onLeave } = connection.session;
      if (onLeave)
        connection.tail = connection.tail
          .then(() => attempt(onLeave(roomOf(message.topic), connection.wire)))
          .catch((error: unknown) => fail(connection.ws, error));
    }
  };
  /** `$join` and `$leave`, acknowledged with the same event. */
  const room = async (connection: Connection, event: string, data: unknown) => {
    const fields = (data && typeof data === "object" ? data : {}) as Record<
      string,
      unknown
    >;
    const { room: name, since } = fields;
    if (!isSocketRoom(name) || (since !== undefined && !isSocketSeq(since)))
      throw new SocketDenied({});
    const topic = definition.topic(name);
    if (event === SOCKET_CONTROL.leave) {
      if (connection.requested.has(topic)) {
        leave(connection, topic);
        await attempt(
          connection.session.leave?.(name, connection.wire) ?? Effect.void,
        );
      }
      control(connection.ws, SOCKET_CONTROL.leave, { room: name });
      return;
    }
    const isOpen = () => !connection.closed && connection.ws.readyState === 1;
    const ok =
      connection.rooms.has(topic) ||
      (connection.rooms.size < definition.maxRooms &&
        (await attempt(connection.session.join(name, connection.wire))));
    if (!isOpen()) {
      // Closed while join ran: close saw no room, so the app's leave is the only call that can undo what join recorded.
      if (ok && !connection.rooms.has(topic))
        await attempt(
          connection.session.leave?.(name, connection.wire) ?? Effect.void,
        );
      return;
    }
    const replay = definition.replay;
    let seq: string | undefined;
    if (replay && connection.rooms.has(topic)) {
      // Already in it, as in a room of the server's choice: live messages may be out, so what came after `since` is a gap.
      if (since === undefined) {
        const from = connection.from.get(topic);
        if (from !== undefined) seq = sign(topic, from);
      } else {
        const start = verify(topic, since);
        const missed = start && (await broker.history!(topic, start, replay));
        if (!missed || missed.length) {
          const head = await broker.head!(topic);
          if (isOpen() && connection.rooms.has(topic))
            tellGap(connection, topic, head);
        }
      }
    } else if (ok && !connection.rooms.has(topic)) {
      const entered = enter(connection, topic);
      connection.requested.add(topic);
      try {
        await entered;
        if (replay && connection.rooms.has(topic)) {
          // Held in this process before reading history, so later emits are in it, kept for after it, or arrive live.
          // A since not signed for this room gets no history, only $gap.
          const start =
            since === undefined
              ? await broker.head!(topic)
              : verify(topic, since);
          const missed =
            start === undefined
              ? undefined
              : await broker.history!(topic, start, replay);
          const restart = missed ? undefined : await broker.head!(topic);
          if (!isOpen()) return;
          if (connection.rooms.has(topic)) {
            if (since === undefined) seq = sign(topic, start!);
            for (const message of missed ?? [])
              if (message.type === "emit") connection.ws.send(frameOf(message));
            if (restart !== undefined) tellGap(connection, topic, restart);
            receiveFrom(
              connection,
              topic,
              restart ??
                missed!
                  .flatMap((m) => (m.type === "emit" && m.seq ? [m.seq] : []))
                  .at(-1) ??
                start!,
            );
          }
        }
      } finally {
        connection.joining.delete(topic);
      }
    }
    // A kick while joining wins.
    control(connection.ws, SOCKET_CONTROL.join, {
      room: name,
      ok: ok && connection.rooms.has(topic),
      ...(seq !== undefined ? { seq } : {}),
    });
  };
  const fail = (ws: Bun.ServerWebSocket<SocketData>, error: unknown) => {
    const denied = failureOf(error) instanceof SocketDenied;
    if (!denied) told(error);
    if (ws.readyState !== 1) return;
    ws.close(
      denied ? SOCKET_CLOSE.policy : SOCKET_CLOSE.serverError,
      denied ? "Message refused" : "Socket handler failed",
    );
  };
  const mounted: MountedSocket = {
    async upgrade(request, server) {
      const resolved = tokenRequest(request);
      const origin = request.headers.get("origin");
      if (
        origin
          ? !(definition.allowedOrigins ?? [publicOrigin(request)]).includes(
              origin,
            )
          : // Browsers send an Origin on every upgrade, so a request without one is no cross-site page.
            definition.allowMissingOrigin === false
      )
        return new Response("Socket origin refused", { status: 403 });
      let session: SocketSession;
      try {
        session = await attempt(definition.connect(resolved));
      } catch (error) {
        const failure = failureOf(error);
        const denied = failure instanceof SocketDenied;
        if (!denied) told(error);
        else if (
          failure.refusal &&
          // A client that does not know it would take the accepted connection for an open one, and stop for good.
          protocols(request).includes(SOCKET_REFUSED_PROTOCOL) &&
          upgradeRefused(request, server, failure.refusal)
        )
          return undefined;
        return new Response("Socket connection refused", {
          status: denied ? 403 : 500,
        });
      }
      const upgraded = server.upgrade(request, {
        data: { mounted, session },
        ...(protocols(request).includes(SOCKET_PROTOCOL) && {
          headers: { "Sec-WebSocket-Protocol": SOCKET_PROTOCOL },
        }),
      });
      return upgraded
        ? undefined
        : new Response("Socket upgrade failed", { status: 400 });
    },
    async open(ws) {
      const id = crypto.randomUUID();
      const wire: SocketWire = {
        id,
        get rooms() {
          return (
            connection.finalRooms ?? new Set([...connection.rooms].map(roomOf))
          );
        },
        get isOpen() {
          return !connection.closed && ws.readyState === 1;
        },
        send(frame) {
          if (!wire.isOpen)
            // Its client left: logged, and nothing for an error tracker.
            throw Object.assign(new Error("Socket is closed"), {
              [ErrorReporter.ignore]: true,
            });
          if (ws.send(frame) === 0) {
            ws.close(SOCKET_CLOSE.tryAgainLater, "Socket buffer full");
            throw new Error("Socket buffer full");
          }
        },
        close() {
          ws.close(SOCKET_CLOSE.normal, "");
        },
      };
      const connection: Connection = {
        ws,
        session: ws.data.session!,
        wire,
        tail: Promise.resolve(),
        pending: 0,
        bytes: 0,
        closed: false,
        rooms: new Set(),
        requested: new Set(),
        joining: new Map(),
        from: new Map(),
      };
      ws.data.connection = connection;
      try {
        await Promise.all(
          connection.session.rooms.map((name) =>
            assign(connection, definition.topic(name)),
          ),
        );
        await attempt(connection.session.open(wire));
      } catch (error) {
        fail(ws, error);
      }
    },
    message(ws, value) {
      const connection = ws.data.connection;
      if (!connection || connection.closed || ws.readyState !== 1) return;
      if (typeof value !== "string") {
        ws.close(SOCKET_CLOSE.unsupportedData, "Only JSON text is supported");
        return;
      }
      const size = byteLength(value);
      if (size > SOCKET_MAX_BYTES) {
        ws.close(SOCKET_CLOSE.tooLarge, "Message too large");
        return;
      }
      let frame: unknown;
      try {
        frame = JSON.parse(value);
      } catch {
        ws.close(SOCKET_CLOSE.invalidPayload, "Expected JSON envelope");
        return;
      }
      if (!isSocketEnvelope(frame)) {
        ws.close(SOCKET_CLOSE.policy, "Invalid socket envelope");
        return;
      }
      if (
        connection.pending >= SOCKET_BUFFER_MESSAGES ||
        connection.bytes + size > SOCKET_BUFFER_BYTES
      ) {
        ws.close(SOCKET_CLOSE.tryAgainLater, "Socket queue full");
        return;
      }
      const { event, data } = frame;
      const isRoom =
        event === SOCKET_CONTROL.join || event === SOCKET_CONTROL.leave;
      connection.pending++;
      connection.bytes += size;
      connection.tail = connection.tail
        .then(async () => {
          if (connection.closed || ws.readyState !== 1) return;
          if (isRoom) await room(connection, event, data);
          else
            await attempt(
              connection.session.message(event, data, connection.wire),
            );
        })
        .catch((error: unknown) => {
          // A declared error answers a handler message; the connection stays
          // open. A failed $join or $leave, or an error with an undeclared
          // code (from a nested action, say), is logged and closes it, which
          // also rejects the client's pending joins.
          const failure = failureOf(error);
          const expected = isDeclaredOrStandard(failure, definition.errors);
          // Nobody is left to answer it to. One of the server's own is told of, with all of its cause.
          if (
            connection.closed &&
            !isRoom &&
            expected &&
            toWireError(failure).status >= 500
          )
            return fail(ws, error);
          // What crashed beside it, such as a cleanup, is in no answer.
          const crashes =
            expected && !isRoom && error instanceof Failed
              ? error.cause.reasons.filter(
                  (reason) =>
                    Cause.isDieReason(reason) && reason.defect !== failure,
                )
              : [];
          if (crashes.length) told(new Failed(Cause.fromReasons(crashes)));
          if (expected && !connection.closed && !isRoom)
            try {
              const reply = encodeFrame(SOCKET_CONTROL.error, {
                event,
                ...toWireError(failure),
              });
              if (byteLength(reply) > SOCKET_MAX_BYTES)
                throw new Error("Socket error too large", { cause: failure });
              if (ws.readyState === 1) ws.send(reply);
              return;
            } catch (unsent) {
              return fail(ws, unsent);
            }
          if (connection.closed && !isRoom && expected) return;
          fail(ws, error);
        })
        .finally(() => {
          connection.pending--;
          connection.bytes -= size;
        });
    },
    async close(ws, code, reason) {
      const connection = ws.data.connection;
      if (!connection || connection.closed) return;
      connection.finalRooms = new Set([...connection.rooms].map(roomOf));
      connection.closed = true;
      for (const topic of connection.rooms) leave(connection, topic);
      try {
        await attempt(connection.session.close(connection.wire, code, reason));
      } catch (error) {
        told(error, " cleanup");
      }
    },
  };
  return mounted;
}
