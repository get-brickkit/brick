// The Node server alone, with a hand-made app behind it that fails where Brick's own never does, and short times.
import { connect, createServer } from "node:net";
import { Duplex, Readable } from "node:stream";
import { nodeServer } from "../../dist/platform/node.js";
import { freePort, isMine, token } from "./own-port.mjs";

const text = new TextEncoder();
let live = 0;
const closes = [];
const sockets = [];
const aborted = [];
const stream = (source = {}, init) => {
  live++;
  return new Response(
    new ReadableStream({
      start: (c) => c.enqueue(text.encode("tick")),
      ...source,
      cancel: () => void live--,
    }),
    init,
  );
};
/** A body whose chunks are there one after the other. */
const chunks = (all, init) =>
  new Response(
    new ReadableStream({
      start(c) {
        for (const one of all) c.enqueue(one);
        c.close();
      },
    }),
    init,
  );
const later = (ms, value) =>
  new Promise((resolve) => setTimeout(() => resolve(value), ms));
const after = (ms, init) =>
  new Response(
    new ReadableStream({
      async start(c) {
        await later(ms);
        c.enqueue(text.encode("abc"));
        c.close();
      },
    }),
    init,
  );
const boom = () => {
  throw new Error("boom");
};

const routes = {
  "/ok": () => new Response("ok"),
  "/who": () => new Response(token),
  // Another kind of stream than the web's own: Node's, which fills it by itself.
  "/node-stream": () =>
    new Response(
      Readable.toWeb(
        Readable.from(
          (function* () {
            for (;;) yield Buffer.alloc(3000);
          })(),
        ),
      ),
      { headers: { "x-a": "a\u0001b" } },
    ),
  "/large": () =>
    chunks(Array.from({ length: 128 }, () => new Uint8Array(65536))),
  "/state": () =>
    new Promise((resolve) =>
      http.getConnections((_, connections) => {
        const read = Math.max(...sockets.map((socket) => socket.bytesRead));
        resolve(Response.json({ live, closes, aborted, connections, read }));
      }),
    ),
  "/throw": boom,
  "/reject": () => Promise.reject(new Error("boom")),
  "/slow": () => later(300, stream()),
  "/never": () => new Promise(() => {}),
  "/stream": () => stream(),
  "/flood": () =>
    stream({ start: undefined, pull: (c) => c.enqueue(new Uint8Array(1024)) }),
  "/bad-header": () => stream({}, { headers: { "x-a": "a\u0001b" } }),
  "/many": () => chunks(Array.from({ length: 40 }, () => text.encode("x"))),
  "/strings": () => chunks(["a", "é"]),
  // Read already, as by a middleware that looks at it.
  "/locked": async () => {
    const answer = new Response("x");
    answer.body.getReader();
    return answer;
  },
  "/number": () => chunks([1]),
  "/fails-first": () => new Response(new ReadableStream({ pull: boom })),
  "/fails-later": () =>
    new Response(
      new ReadableStream({
        async pull(c) {
          await later(20);
          c.error(new Error("boom"));
        },
      }),
    ),
  "/late": () => after(100, { headers: { "content-length": "3" } }),
  "/short": () => after(100, { headers: { "content-length": "10" } }),
  "/long": () => after(100, { headers: { "content-length": "1" } }),
  "/teapot": () =>
    new Response("no", {
      status: 418,
      statusText: "Short and stout",
      headers: { "content-length": "9", "transfer-encoding": "gzip" },
    }),
  "/late-gzip": () =>
    after(100, {
      headers: { "content-length": "9", "transfer-encoding": "gzip" },
    }),
  "/204": () => new Response(null, { status: 204 }),
  "/205": () => new Response(null, { status: 205 }),
  // Fails because the client left, as a `fetch` with the request's signal does.
  "/left": (request) =>
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(text.encode("tick"));
          request.signal.addEventListener("abort", () =>
            c.error(new Error("left")),
          );
        },
      }),
    ),
  "/length": () => new Response(null, { headers: { "content-length": "42" } }),
  "/bad-length": () =>
    new Response(null, {
      headers: { "content-length": "42", "x-a": "a\u0001b" },
    }),
  "/not-a-length": () => after(100, { headers: { "content-length": "abc" } }),
  "/watch": (request) => {
    // Aborted already, or later.
    const left = () => aborted.push("/watch");
    if (request.signal.aborted) left();
    else request.signal.addEventListener("abort", left);
    return later(300, new Response("late"));
  },
  // Reads a body past the limit, and answers a stream all the same.
  "/over": async (request) => {
    try {
      for await (const _ of request.body);
    } catch {}
    return stream();
  },
};

const handlers = {
  fetch(request, server) {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname !== "/ws") return routes[pathname](request);
    request.signal.addEventListener("abort", () => aborted.push(pathname));
    if (server.upgrade(request, { data: searchParams.get("fail") })) return;
    return new Response("no", { status: 400 });
  },
  sockets: {
    websocket: {
      open: (socket) => (socket.data === "open" ? boom() : undefined),
      message(socket, message) {
        if (message === "throw") boom();
        if (message === "reject") return Promise.reject(new Error("boom"));
        if (message === "long") return socket.close(4000, "é".repeat(100));
        if (message === "refill") {
          // One buffer for every frame, far more than the connection takes at once.
          const buffer = new Uint8Array(65536);
          for (let n = 0; n < 200; n++) socket.send(buffer.fill(n));
          return;
        }
        if (message === "code") return socket.close(1005, "no such frame");
        socket.send(message);
      },
      close(socket, code, reason) {
        closes.push([code, reason]);
        if (socket.data === "close") boom();
      },
    },
  },
};

const idle = process.argv[2] === "patient" ? 60_000 : 500;
const times = { idle, ping: 200, headers: 500, check: 100 };
/** A connection that does not say how much it has read. */
class Uncounted extends Duplex {
  constructor(socket) {
    super();
    this.socket = socket;
    socket.on("data", (data) => this.push(data));
    socket.on("end", () => this.push(null));
    socket.on("close", () => this.destroy());
    socket.on("error", () => {});
  }
  _read() {}
  _write(chunk, _, done) {
    this.socket.write(chunk, done);
  }
  _destroy(error, done) {
    this.socket.destroy();
    done(error);
  }
  setTimeout() {
    return this;
  }
}
let http, server, front;
const serve = async () => {
  ({ http, server } = nodeServer(handlers, await freePort(), times));
  http.on("connection", (socket) => sockets.push(socket));
  // A host's own listener, which gives up an answer before its turn.
  http.on("request", (message, outgoing) => {
    if (message.url === "/given-up") outgoing.destroy();
  });
  if (process.argv[2] === "writing") {
    // The answer before an upgrade writes in the very turn that the upgrade comes in.
    let last;
    http.prependListener("request", (_, outgoing) => (last = outgoing));
    http.prependListener("upgrade", () =>
      queueMicrotask(() => last.write("tock")),
    );
  }
  if (process.argv[2] === "early") {
    // A client that leaves while its request waits for the libraries.
    const socket = connect(server.port, "127.0.0.1", () => {
      socket.write("GET /watch HTTP/1.1\r\nhost: x\r\n\r\n", () =>
        setTimeout(() => socket.resetAndDestroy(), 20),
      );
    });
  }
};
await serve();
const proven = () =>
  server.listening.then(
    () => isMine(server.port),
    // Without the libraries it listens all the same.
    (error) => error.code !== "EADDRINUSE",
  );
while (!(await proven())) {
  await server.stop(true);
  await serve();
}
if (process.argv[2] === "uncounted") {
  const port = await freePort();
  front = createServer((socket) =>
    http.emit("connection", new Uncounted(socket)),
  );
  await new Promise((resolve) => front.listen(port, resolve));
}
console.log(`port ${front?.address().port ?? server.port}`);
