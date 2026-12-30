// The server of Node: `node:http`, with the two parts of `@effect/platform-node`, an optional peer that only this file
// loads. It does what `Bun.serve` does in `bun.ts`, whose limits and defaults it copies.
import {
  createServer,
  IncomingMessage,
  ServerResponse,
  validateHeaderValue,
  type Server,
} from "node:http";
import type { Socket } from "node:net";
import { pipeline, Readable } from "node:stream";
import { Effect, Scope } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import type { HostSocket, HostSocketServer } from "../socket-host";
import { serve as serveOnBun } from "./bun";
import { bytesOf, capped, drop, MAX_BODY_BYTES, settled } from "./node-body";
import type {
  PeerServer,
  Platform,
  PlatformServer,
  ServerHandlers,
} from "./types";

/** `idleTimeout` of `Bun.serve`. */
const IDLE_MS = 10_000;
/** A socket that does not answer a ping within this time is gone. Bun gives one 120 s. */
const PING_MS = 60_000;
/** How long a client may take to finish a close. */
const CLOSE_MS = 10_000;
/** How long a client may take to send the head of a request, and how often that is looked at. */
const HEADERS_MS = 10_000;
const CHECK_MS = 1000;
/** The most requests of a connection that may wait for the answers before them. */
const MAX_WAITING = 256;
/** How much a connection sends behind the first request that waits, before it is read no more until that has its turn. */
const WAITING_BYTES = 32 * 1024;
/** A close reason may hold this many bytes. */
const REASON_BYTES = 123;
/** A test passes shorter ones. */
const TIMES = {
  idle: IDLE_MS,
  ping: PING_MS,
  headers: HEADERS_MS,
  check: CHECK_MS,
};

/**
 * Only a WebSocket handshake is upgraded: a `GET` with no body. Any other request with an `Upgrade` header, such as
 * `h2c` or a `POST`, is served as plain HTTP, as on Bun. Node reads this once the method and the headers are set.
 */
const UPGRADE = Symbol();
class Incoming extends IncomingMessage {
  declare [UPGRADE]: boolean;
  get upgrade() {
    // Node closes a `CONNECT` that nobody takes, which is right.
    if (this.method === "CONNECT") return this[UPGRADE];
    return (
      this[UPGRADE] &&
      this.method === "GET" &&
      this.headers.upgrade?.toLowerCase() === "websocket" &&
      this.headers["transfer-encoding"] === undefined &&
      !Number(this.headers["content-length"])
    );
  }
  set upgrade(value: boolean) {
    this[UPGRADE] = value;
  }
}

/** Runs a callback that nothing awaits. Whatever it throws is logged, and never ends the process. */
function guarded(run: () => unknown, failed?: () => void): void {
  new Promise((resolve) => resolve(run())).catch((error) => {
    console.error("[Brick] A server callback failed:", error);
    failed?.();
  });
}

/** A `Host` that is given twice or would change what the URL is made of it, or a target that names no path of HTTP. */
const malformed = ({ rawHeaders, url }: IncomingMessage) => {
  // Not `headersDistinct`, which throws on Node 22.19 for a header with the name of a property of every object.
  const hosts = rawHeaders.filter(
    (_, at) => at % 2 && rawHeaders[at - 1]!.toLowerCase() === "host",
  );
  return (
    hosts.length > 1 ||
    /[/\\?#@\s]/.test(hosts[0] ?? "") ||
    !/^(\/|https?:\/\/)/i.test(url!)
  );
};

async function load() {
  try {
    // Each right in the `try`: there a bundler leaves a package that is not installed for the run to find.
    const http = await import("@effect/platform-node/NodeHttpServer");
    const request = await import("@effect/platform-node/NodeHttpServerRequest");
    const ws = await import("@effect/platform-node/NodeWS");
    return { ...http, ...request, WebSocketServer: ws.WebSocketServer };
  } catch (cause) {
    if (!(cause as { code?: string }).code?.endsWith("MODULE_NOT_FOUND"))
      throw cause;
    throw new Error(
      "Brick: a server on Node needs @effect/platform-node, an optional peer of @brickkit/core. Install it: npm install @effect/platform-node",
      { cause },
    );
  }
}
type Libraries = Awaited<ReturnType<typeof load>>;

/** A request that came in, by the `Request` the app was given for it. */
type Peers = WeakMap<Request, { socket: Socket; address: string | undefined }>;
/** An upgrade that the app has not accepted yet, and what stops listening for its client to leave. */
type Waiting = WeakMap<
  Request,
  {
    message: IncomingMessage;
    socket: Socket;
    head: Buffer;
    release: () => void;
  }
>;
/** One open WebSocket, for `stop`. */
type Open = Set<(code: number, reason: string) => void>;

const tooLarge = () =>
  HttpServerResponse.empty({ status: 413, headers: { connection: "close" } });

/** Reads the body of an answer. One that breaks is logged, unless its client has left. */
const bodyOf = (response: Response, gone: AbortSignal, waits: () => void) =>
  response.body &&
  settled(response.body, waits, (error) => {
    if (!gone.aborted)
      console.error("[Brick] The body of a response failed:", error);
  });

const unsendable = (error: unknown) =>
  console.error("[Brick] A response could not be sent:", error);

/**
 * The head of an answer. How its body is framed is this server's: the app's `transfer-encoding` and `trailer` are left
 * out, and its `content-length` counts only where no body follows.
 *
 * @throws For a value that Node refuses to send. Node would find it half way, and could then send nothing at all.
 */
function headOf(
  response: Response,
  body: Uint8Array | ReadableStream | null,
  method: string | undefined,
) {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    validateHeaderValue(name, value);
    if (
      !["set-cookie", "transfer-encoding", "trailer"].includes(name) &&
      // An app may close the connection, but not keep one that this server closes.
      (name !== "connection" || /\bclose\b/i.test(value))
    )
      headers[name] = value;
  });
  const { status } = response;
  const bodiless = method === "HEAD" || status === 304;
  if (!bodiless || !/^\d+$/.test(headers["content-length"] ?? ""))
    delete headers["content-length"];
  if (body instanceof Uint8Array)
    headers["content-length"] = String(body.byteLength);
  // Node would send the empty body as chunks.
  else if (!body && !bodiless && status !== 204)
    headers["content-length"] = "0";
  return {
    status,
    statusText: response.statusText || undefined,
    headers,
  };
}

/** The `request` listener: `NodeHttpServer.makeHandler` around the app's `fetch`. */
function httpHandler(
  { makeHandler, toIncomingMessage, toServerResponse }: Libraries,
  handlers: ServerHandlers,
  server: HostSocketServer & PeerServer,
  peers: Peers,
) {
  const respond = Effect.gen(function* () {
    const incoming = yield* HttpServerRequest.HttpServerRequest;
    const message = toIncomingMessage(incoming);
    const outgoing = toServerResponse(incoming) as ServerResponse;
    const declared = message.headers["content-length"];
    if (Number(declared) > MAX_BODY_BYTES) return tooLarge();
    // `request.signal` aborts when the client leaves, also while the body of the answer goes out.
    const gone = new AbortController();
    outgoing.once("close", () => {
      if (!outgoing.writableFinished) gone.abort();
    });
    outgoing.prependListener("finish", () => {
      if (message.complete) return;
      // As on Bun for an app that still reads. The listener of a body that was read in part keeps the rest from being
      // read away, and the next request with it.
      message.emit("error", new Error("Answered before the body was read"));
      message.removeAllListeners("readable");
    });
    // It may have left while the request waited for the libraries.
    if (outgoing.destroyed || message.socket.destroyed) gone.abort();
    let request = yield* HttpServerRequest.toWeb(incoming, {
      signal: gone.signal,
    }).pipe(Effect.catchCause(() => Effect.succeed(undefined)));
    if (!request) return HttpServerResponse.empty({ status: 400 });
    let over = false;
    if (request.body) {
      if (message.headers["transfer-encoding"] !== undefined)
        request = capped(request, () => (over = true));
      // As on Bun: a request that sends no body has none, not an empty one.
      else if (!Number(declared))
        request = new Request(request.url, {
          method: request.method,
          headers: request.headers,
          signal: request.signal,
        });
    }
    const { socket } = message;
    peers.set(request, { socket, address: socket.remoteAddress });
    const asked = request;
    // A head that waits for the first chunk is sent without it.
    const waits = () => {
      if (outgoing.headersSent) outgoing.flushHeaders();
    };
    const answered = yield* Effect.promise(async () => {
      const response = await handlers.fetch(asked, server);
      if (!response) return undefined;
      return [response, await bodyOf(response, gone.signal, waits)] as const;
    });
    const [response, body = null] = answered ?? [];
    // The host has answered it.
    if (outgoing.headersSent) {
      drop(body);
      if (!outgoing.closed)
        yield* Effect.promise(
          () => new Promise((resolve) => outgoing.once("close", resolve)),
        );
      return HttpServerResponse.empty();
    }
    if (over) {
      drop(body);
      return tooLarge();
    }
    if (!response) return HttpServerResponse.empty({ status: 500 });
    let head: ReturnType<typeof headOf>;
    try {
      head = headOf(response, body, message.method);
    } catch (error) {
      unsendable(error);
      drop(body);
      return HttpServerResponse.empty({ status: 500 });
    }
    // Set here, as they were written: Effect would parse each cookie and write it again.
    const cookies = response.headers.getSetCookie();
    if (cookies.length) outgoing.setHeader("set-cookie", cookies);
    if (body instanceof Uint8Array)
      return HttpServerResponse.uint8Array(body, head);
    return body
      ? HttpServerResponse.raw(body, head)
      : HttpServerResponse.empty(head);
  });
  return Effect.runSync(
    makeHandler(respond, { scope: Scope.makeUnsafe("parallel") }),
  );
}

/** A connection of `ws` as the app's sockets use one, which behaves as a `Bun.ServerWebSocket`. */
function connect(
  ws: import("@effect/platform-node/NodeWS").WebSocket,
  data: unknown,
  websocket: NonNullable<ServerHandlers["sockets"]>["websocket"],
  topics: Map<string, Set<HostSocket>>,
  open: Open,
  pingMs: number,
  connection: Socket,
) {
  const mine = new Set<string>();
  let over = false;
  /** What it had sent at the last ping. Anything since, such as a pong or a part of a long frame, says that it is there. */
  let read = -1;
  const leave = (topic: string) => {
    mine.delete(topic);
    const members = topics.get(topic);
    if (members?.delete(socket) && !members.size) topics.delete(topic);
  };
  /** Once, and at once also when this side closes, as Bun calls `close`. */
  const end = (code: number, reason: string) => {
    if (over) return;
    over = true;
    clearInterval(pinging);
    open.delete(close);
    for (const topic of mine) leave(topic);
    guarded(() => websocket.close?.(socket, code, reason));
  };
  const close = (code = 1000, reason = "") => {
    if (over || ws.readyState !== 1) return;
    // Cut at a whole character, as Bun cuts it.
    const text = new TextDecoder().decode(
      Buffer.from(reason).subarray(0, REASON_BYTES),
      { stream: true },
    );
    try {
      ws.close(code, text);
    } catch {
      // A code that no close frame may carry.
      ws.close();
    }
    end(code, text);
  };
  const socket: HostSocket = {
    data,
    get readyState() {
      return over ? 3 : ws.readyState;
    },
    send(frame) {
      if (over || ws.readyState !== 1) return 0;
      const limit = websocket.backpressureLimit;
      if (limit !== undefined && ws.bufferedAmount > limit) {
        // After the caller, which may close it with a reason of its own.
        if (websocket.closeOnBackpressureLimit)
          queueMicrotask(() => {
            if (over || ws.readyState !== 1) return;
            end(1006, "");
            ws.terminate();
          });
        return 0;
      }
      ws.send(typeof frame === "string" ? frame : bytesOf(frame));
      return Buffer.byteLength(frame as string) || 1;
    },
    close,
    subscribe(topic) {
      if (over) return;
      mine.add(topic);
      topics.set(topic, (topics.get(topic) ?? new Set()).add(socket));
    },
    unsubscribe: leave,
    isSubscribed: (topic) => mine.has(topic),
  };
  const pinging = setInterval(() => {
    if (connection.bytesRead === read) {
      end(1006, "");
      return ws.terminate();
    }
    read = connection.bytesRead;
    if (ws.readyState === 1) ws.ping();
  }, pingMs);
  pinging.unref();
  open.add(close);
  // `ws` closes a frame over the limit itself, with no reason.
  const closeWs = ws.close.bind(ws);
  ws.close = (code, reason) =>
    closeWs(
      code,
      code === 1009 && !reason ? "Received too big message" : reason,
    );
  // For a host's own kind of connection, which may not count what it reads.
  const heard = () => void (read = -1);
  ws.on("ping", heard).on("pong", heard).on("message", heard);
  ws.on("message", (value, binary) => {
    if (over) return;
    guarded(() =>
      websocket.message?.(
        socket,
        binary ? (value as Buffer) : value.toString(),
      ),
    );
  });
  ws.on("close", (code, reason) => end(code, reason.toString()));
  // A broken connection, or a frame over the limit: `close` follows.
  ws.on("error", () => {});
  return socket;
}

/** Writes what the app answered to an upgrade it did not accept, and closes the connection. */
async function refuse(
  message: IncomingMessage,
  socket: Socket,
  response: Response,
  gone: AbortSignal,
): Promise<void> {
  let outgoing: ServerResponse | undefined;
  const waits = () => outgoing?.flushHeaders();
  let body: Uint8Array | ReadableStream | null = null;
  const begin = (answer: Response) => {
    const made = new ServerResponse(message);
    made.shouldKeepAlive = false;
    const { status, statusText, headers } = headOf(
      answer,
      body,
      message.method,
    );
    if (statusText) made.statusMessage = statusText;
    const cookies = answer.headers.getSetCookie();
    if (cookies.length) made.setHeader("set-cookie", cookies);
    // Throws here for what cannot be sent, before the connection is this answer's.
    return made.writeHead(status, { ...headers, connection: "close" });
  };
  const failed = () => {
    drop(body);
    body = null;
    return begin(new Response(null, { status: 500 }));
  };
  try {
    body = await bodyOf(response, gone, waits);
    outgoing = begin(response);
  } catch (error) {
    // A body that breaks is logged where it is read.
    if (body || !response.body) unsendable(error);
    outgoing = failed();
  }
  if (socket.destroyed) return drop(body);
  outgoing.assignSocket(socket);
  outgoing.once("finish", () => socket.end(() => socket.destroy()));
  socket.resume();
  if (!(body instanceof ReadableStream)) return void outgoing.end(body);
  // Node has stopped to tell an answer that it can go on.
  const answer = outgoing;
  socket.on("drain", () => answer.emit("drain"));
  // Cancels the body when the client leaves.
  pipeline(Readable.fromWeb(body as never), outgoing, (error) => {
    if (error) socket.destroy();
  });
}

const requestOf = (message: IncomingMessage, signal: AbortSignal): Request => {
  const url = message.url ?? "/";
  const headers = new Headers();
  for (const [name, value] of Object.entries(message.headers))
    for (const one of [value ?? []].flat()) headers.append(name, one);
  return new Request(
    new URL(
      url.startsWith("/") ? `.${url}` : url,
      `http://${message.headers.host ?? "localhost"}`,
    ),
    { method: message.method, headers, signal },
  );
};

/**
 * A `node:http` server of the app. With `port` it listens at once, and a request
 * that comes before the libraries are loaded waits.
 */
export function nodeServer(
  handlers: ServerHandlers,
  port?: number,
  times = TIMES,
): { http: Server; server: PlatformServer } {
  const http = createServer({
    IncomingMessage: Incoming,
    connectionsCheckingInterval: times.check,
    // As on Bun, which gives the app every value of a header that is sent twice.
    joinDuplicateHeaders: true,
  });
  http.headersTimeout = times.headers;
  http.timeout = times.idle;
  http.keepAliveTimeout = times.idle;
  // Bun has no limit on a whole request: a long upload that keeps sending goes on.
  http.requestTimeout = 0;
  // Their size is limited, and past a count Node 22.19 drops the rest without a word.
  http.maxHeadersCount = 0;
  /** Each connection: its requests that wait, the answer that is its turn, and the last one. */
  const connections = new Map<
    Socket,
    {
      waiting: number;
      /** `bytesRead` when the first of them came. */
      from: number;
      /** Too much waits, so nothing is read. */
      full: boolean;
      current?: ServerResponse;
      last?: ServerResponse;
    }
  >();
  http.on("connection", (socket) => {
    const connection = { waiting: 0, from: 0, full: false };
    connections.set(socket, connection);
    // Node reads on by itself, for one when an answer has been sent.
    socket.on("resume", () => void (connection.full && socket.pause()));
    socket.once("close", () => connections.delete(socket));
  });

  const peers: Peers = new WeakMap();
  const waiting: Waiting = new WeakMap();
  const topics = new Map<string, Set<HostSocket>>();
  const open: Open = new Set();
  const websocket = handlers.sockets?.websocket;
  let accept:
    | ((request: Request, data: unknown, headers?: HeadersInit) => boolean)
    | undefined;
  const hosted: HostSocketServer & PeerServer = {
    requestIP(request) {
      const address = peers.get(request)?.address;
      return address === undefined ? null : { address };
    },
    publish(topic, frame) {
      for (const socket of topics.get(topic) ?? []) socket.send(frame);
    },
    upgrade: (request, { data, headers }) =>
      accept?.(request, data, headers) ?? false,
  };

  const loading = load().then((libraries) => {
    if (websocket) {
      const wss = new libraries.WebSocketServer({
        noServer: true,
        clientTracking: false,
        maxPayload: websocket.maxPayloadLength ?? 16 * 1024 * 1024,
        closeTimeout: CLOSE_MS,
      } as ConstructorParameters<Libraries["WebSocketServer"]>[0]);
      accept = (request, data, headers) => {
        const from = waiting.get(request);
        if (!from || from.socket.destroyed) return false;
        const { message, socket, head, release } = from;
        // `ws` would answer a bad handshake itself, and the app answers it here as on Bun.
        const version = message.headers["sec-websocket-version"];
        if (
          message.method !== "GET" ||
          !/^[+/0-9A-Za-z]{22}==$/.test(
            message.headers["sec-websocket-key"] ?? "",
          ) ||
          (version !== "13" && version !== "8")
        )
          return false;
        waiting.delete(request);
        // `ws` picks the first protocol offered, as Bun does when the app names none.
        const protocol = new Headers(headers).get("sec-websocket-protocol");
        if (protocol) message.headers["sec-websocket-protocol"] = protocol;
        let accepted = false;
        wss.handleUpgrade(message, socket, head, (ws) => {
          accepted = true;
          socket.removeAllListeners("timeout");
          release();
          const connection = connect(
            ws,
            data,
            websocket,
            topics,
            open,
            times.ping,
            socket,
          );
          guarded(() => websocket.open?.(connection));
        });
        return accepted;
      };
    }
    return httpHandler(libraries, handlers, hosted, peers);
  });
  let handle: ((q: IncomingMessage, s: ServerResponse) => void) | undefined;
  /** Runs `use` once the libraries are loaded: at once, when they are. `failed` takes what either callback throws. */
  const loaded = (
    use: () => unknown,
    not: () => unknown,
    failed: () => void,
  ) => {
    const run = () => guarded(use, failed);
    if (handle) run();
    else void loading.then(run, () => guarded(not, failed));
  };
  void loading.then(
    (handler) => (handle = handler),
    () => {},
  );
  /**
   * One request of a connection at a time, as on Bun. Node keeps the answers in order, and gives each the connection
   * when it is its turn: only then does the app get the request.
   */
  const onRequest = (message: IncomingMessage, outgoing: ServerResponse) => {
    const { socket } = message;
    const connection = connections.get(socket);
    // Node goes on with what it has read of a connection that was destroyed.
    if (!connection || socket.destroyed) return;
    connection.last = outgoing;
    // Node has dropped what came behind an `Upgrade` that is not taken, so the rest makes no sense.
    if (message.headers.upgrade !== undefined) outgoing.shouldKeepAlive = false;
    const answer = (use: () => unknown) => () =>
      // A listener of the host may have answered it.
      outgoing.headersSent ? undefined : use();
    const failed = () => {
      if (!outgoing.headersSent) outgoing.destroy();
    };
    const turn = () => {
      connection.current = outgoing;
      // After every other listener.
      queueMicrotask(() =>
        guarded(() => {
          if (outgoing.headersSent) return;
          if (malformed(message))
            return void outgoing.writeHead(400, { connection: "close" }).end();
          loaded(
            answer(() => handle!(message, outgoing)),
            answer(() => outgoing.writeHead(503).end()),
            failed,
          );
        }, failed),
      );
    };
    if (outgoing.socket) return turn();
    if (++connection.waiting > MAX_WAITING) return void socket.destroy();
    if (connection.waiting === 1) connection.from = socket.bytesRead;
    else if (socket.bytesRead - connection.from > WAITING_BYTES) {
      connection.full = true;
      socket.pause();
    }
    outgoing.once("socket", () => {
      // The host has: Node would wait for it.
      if (outgoing.destroyed) return void socket.destroy();
      if (!--connection.waiting && connection.full) {
        connection.full = false;
        socket.resume();
      }
      turn();
    });
  };
  http.on("request", onRequest);
  // Node would answer an `Expect` that it does not know itself, out of turn.
  http.on("checkExpectation", onRequest);
  const onUpgrade = (message: IncomingMessage, head: Buffer) => {
    const { socket } = message;
    socket.on("timeout", () => socket.destroy());
    const gone = new AbortController();
    // Nothing else reads this connection now: a client that ends its side before the answer has left.
    const left = () => socket.destroy();
    const abort = () => {
      if (!socket.writableFinished) gone.abort();
    };
    socket.once("end", left).once("close", abort);
    const release = () => void socket.off("end", left).off("close", abort);
    const answer = (status: number) =>
      refuse(message, socket, new Response(null, { status }), gone.signal);
    const ask = async () => {
      let request: Request;
      try {
        request = requestOf(message, gone.signal);
      } catch {
        return answer(400);
      }
      waiting.set(request, { message, socket, head, release });
      peers.set(request, { socket, address: socket.remoteAddress });
      const response = await handlers.fetch(request, hosted);
      if (response) await refuse(message, socket, response, gone.signal);
    };
    const upgrade = () => {
      if (socket.destroyed || socket.writableEnded) return socket.destroy();
      socket.setTimeout(times.idle);
      if (malformed(message)) return answer(400);
      loaded(
        ask,
        () => answer(503),
        () => guarded(() => answer(500), left),
      );
    };
    const run = () => guarded(upgrade, left);
    const connection = connections.get(socket);
    const before = connection?.last;
    if (!before || before.closed) return run();
    // Node has stopped to tell an answer that it can go on.
    const drained = () => connection.current?.emit("drain");
    socket.on("drain", drained);
    before.once("close", () => {
      socket.off("drain", drained);
      run();
    });
  };
  if (websocket)
    // The stream that is passed is not always the connection from Node 26 on.
    http.on("upgrade", (message, _stream, head: Buffer) => {
      const { socket } = message;
      // At once, as Node has stopped to listen for one.
      socket.on("error", () => {});
      const connection = connections.get(socket);
      // What comes next is for whoever takes the upgrade.
      if (connection) connection.full = false;
      const { bytesWritten } = socket;
      const last = connection?.last;
      // After every other listener: one of the host may have accepted it, and reads the connection or has written to it.
      queueMicrotask(() => {
        const taken =
          socket.listenerCount("data") > 0 ||
          // An answer before it may write too.
          ((!last || last.closed) && socket.bytesWritten !== bytesWritten);
        if (!taken) onUpgrade(message, head);
      });
    });

  let bound = Promise.resolve();
  if (port !== undefined) {
    bound = new Promise((resolve, reject) => {
      http.once("listening", resolve);
      // A second `listen` closes this server before it listens.
      http.once("close", resolve);
      http.on("error", reject);
    });
    // Binds at once in a process of its own, so the port is known when this returns.
    http.listen(port);
  }
  const address = () => {
    const at = http.address();
    return at && typeof at === "object" ? at.port : undefined;
  };
  const started = address();
  const listening = Promise.all([loading, bound]).then(() => {});
  listening.catch(() => {});

  const server: PlatformServer = {
    get port() {
      return address() ?? started ?? port;
    },
    get url() {
      return new URL(`http://localhost:${this.port ?? 0}/`);
    },
    requestIP: hosted.requestIP,
    timeout(request, seconds) {
      peers.get(request)?.socket.setTimeout(seconds * 1000);
    },
    listening,
    stop(force) {
      // A host may still call it, or have called it with a name that is being looked up.
      http.listen = () => {
        throw new Error(
          "Brick: the app has stopped, so its server cannot listen.",
        );
      };
      http.once("listening", () => http.close());
      const closed = new Promise<void>((resolve) =>
        http.close(() => resolve()),
      );
      // `close` has ended the idle connections already.
      if (!force) return closed;
      for (const close of open) close(1001, "Server closed");
      // Also the upgraded ones, which `closeAllConnections` leaves.
      for (const socket of connections.keys()) socket.destroy();
      return closed;
    },
  };
  return { http, server };
}

/** On Bun, which a bundler that targets Node may run this on, the server is Bun's. */
export const serve: Platform["serve"] = process.versions.bun
  ? serveOnBun
  : (handlers, { port }) => nodeServer(handlers, port).server;
