// The app that the attacks of the conformance suite run against, in a process of its own.
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import { Effect } from "effect";
import * as Brick from "../../dist/index.js";
import { socket } from "../../../sockets/dist/index.js";
import { listenOwn, who } from "./own-port.mjs";

const service = Brick.Service("one");
service.action({
  name: "post",
  strict: false,
  execute: () => Effect.succeed("done"),
});
socket(service, { name: "live", input: {}, output: {}, handlers: {} });

let cancelled = 0;
// The streams that are still open.
let live = 0;
const stream = (source) => {
  live++;
  return new Response(
    new ReadableStream({
      ...source,
      cancel: () => void (cancelled++, live--),
    }),
  );
};
const endless = () =>
  stream({ start: (c) => c.enqueue(new TextEncoder().encode("tick")) });
const get = (path, answer, wait = 0) => ({
  method: "GET",
  path,
  handler: () =>
    Effect.sleep(wait).pipe(
      Effect.andThen(Effect.promise(async () => answer())),
    ),
});

const text = new TextEncoder();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** A body that `write` sends, some time after its head. */
const late = (write, headers) =>
  new Response(
    new ReadableStream({
      async start(c) {
        await wait(30);
        await write(c);
        c.close();
      },
    }),
    { headers },
  );
const abc = (c) => c.enqueue(text.encode("abc"));
// How many `/one-by-one` run at once, and the most that did.
let running = 0;
let most = 0;

const makeApp = () =>
  Brick.App({
    services: [service],
    requestLogging: false,
    docs: false,
    endpoints: [
      who,
      get("/ok", () => "ok"),
      get("/slow", () => "slow", 300),
      get(
        "/bad-header",
        () => new Response("x", { headers: { "x-a": "a\u0001b" } }),
      ),
      get("/stream", endless),
      get("/slow-stream", endless, 500),
      // Sends a head, and then nothing.
      get("/slow-silent", () => stream({}), 500),
      get("/flood", () =>
        stream({ pull: (c) => c.enqueue(new Uint8Array(65536)) }),
      ),
      // Tiny chunks, without end.
      get("/drip", () => stream({ pull: (c) => c.enqueue(text.encode("x")) })),
      get("/fails", () =>
        late(() => {
          throw new Error("this stream breaks");
        }),
      ),
      // 8 MB, more than a connection takes at once.
      get("/big", () => {
        let sent = 0;
        return new Response(
          new ReadableStream({
            pull: (c) =>
              sent++ < 128 ? c.enqueue(new Uint8Array(65536)) : c.close(),
          }),
        );
      }),
      {
        method: "GET",
        path: "/one-by-one",
        handler: ({ request }) =>
          Effect.promise(async () => {
            most = Math.max(most, ++running);
            await wait(Number(request.headers.get("x-wait") ?? 0));
            running--;
            return `<${request.headers.get("x-n")}>`;
          }),
      },
      get("/most", () => String(most)),
      // Heads that must not change how the body is framed.
      get("/late-length", () => late(abc, { "content-length": "10" })),
      get("/late-gzip", () => late(abc, { "transfer-encoding": "gzip" })),
      get("/late-identity", () =>
        late(abc, { "transfer-encoding": "identity" }),
      ),
      get(
        "/trailer",
        () => new Response("abc", { headers: { trailer: "x-t" } }),
      ),
      get(
        "/bad-header-length",
        () =>
          new Response("abc", {
            headers: { "content-length": "3", "x-a": "a\u0001b" },
          }),
      ),
      // `fetch` has unpacked the body, and still names the length it had.
      get("/proxied", () =>
        fetch(`http://127.0.0.1:${upstream.address().port}`),
      ),
      get(
        "/buffers",
        () =>
          new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(new Uint8Array([97, 98]).buffer);
                c.enqueue(new Uint16Array([0x6463]));
                c.close();
              },
            }),
          ),
      ),
      get("/late-buffers", () =>
        late((c) => {
          c.enqueue(new Uint8Array([97, 98]).buffer);
          c.enqueue(new Uint16Array([0x6463]));
        }),
      ),
      // Fills one buffer again and again.
      get("/one-buffer", () => {
        const buffer = new Uint8Array(1);
        let sent = 0;
        return new Response(
          new ReadableStream(
            {
              async pull(c) {
                // Long enough for a reader to have taken the one before.
                for (let i = 0; i < 20; i++) await Promise.resolve();
                if (sent === 4) return c.close();
                buffer[0] = 97 + sent++;
                c.enqueue(buffer);
              },
            },
            { highWaterMark: 0 },
          ),
        );
      }),
      get(
        "/keeps",
        () => new Response("keeps", { headers: { connection: "keep-alive" } }),
      ),
      // Bodies that are not read, read in part and refused.
      ...Object.entries({
        "/unread": () => {},
        "/partly": (reader) => reader.read(),
        "/given-up": async (reader) => {
          await reader.read();
          await reader.cancel();
        },
      }).map(([path, read]) => ({
        method: "POST",
        path,
        streamBody: true,
        handler: ({ request }) =>
          Effect.promise(async () => {
            await read(request.body.getReader());
            return "done";
          }),
      })),
      {
        method: "POST",
        path: "/limited",
        maxBodyBytes: 1000,
        handler: () => Effect.succeed("done"),
      },
      get("/204", () => new Response(null, { status: 204 })),
      get("/205", () => new Response(null, { status: 205 })),
      get("/cancelled", () => String(cancelled)),
      get("/live", () => String(live)),
      // What `Bun.serve` sends with a length, and what it sends as it comes.
      get("/response", () => new Response("12345")),
      get(
        "/wrong-length",
        () =>
          new Response("12345", {
            headers: { "content-length": "2", "transfer-encoding": "chunked" },
          }),
      ),
      get("/empty", () => new Response(null)),
      get(
        "/silent",
        () =>
          new Response(new ReadableStream({}), {
            headers: { "content-type": "text/event-stream" },
          }),
      ),
      {
        method: "GET",
        path: "/auth",
        handler: ({ request }) =>
          Effect.succeed(request.headers.get("authorization")),
      },
      {
        method: "POST",
        path: "/echo",
        handler: ({ body }) => Effect.succeed({ body: body ?? null }),
      },
    ],
  });

const upstream = createServer((_, answer) => {
  const packed = gzipSync("abc".repeat(1000));
  answer.writeHead(200, {
    "content-encoding": "gzip",
    "content-length": packed.length,
  });
  setTimeout(() => answer.end(packed), 30);
});
// On every address: macOS would give the port of another server to one of 127.0.0.1 alone.
await new Promise((resolve) => upstream.listen(0, resolve));

let app;
const port = await listenOwn((port) => {
  // Another one each time: on Node a port that is taken stops the app.
  void app?.stop(true);
  app = makeApp();
  // A second `listen` before the first one listens.
  if (process.argv[2] === "twice") app.listen(0);
  app.listen(port);
});
await app.start();
console.log(`port ${port}`);
process.once("SIGTERM", () => void app.stop());
