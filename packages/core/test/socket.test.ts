import { expect, it, spyOn } from "bun:test";
import {
  BrickSocketError,
  createBrickClient,
  type BrickClientSocket,
} from "../src/client";
import { Context, Effect, Layer, Schema } from "effect";
import * as Brick from "../src";
import { defineServiceSocket } from "../src/socket";
import type { SocketSession } from "../src/socket-types";
import { track } from "./helpers";
import {
  chatContract,
  closed,
  message,
  openSocket as open,
  run,
  start,
  upgradeStatus,
  waitFor,
} from "./socket-helpers";
import { replayScenario } from "./socket-replay";

class Prefix extends Context.Service<Prefix, string>()("test/Prefix") {
  static layer = Layer.succeed(Prefix)("layer:");
}

class Actor extends Context.Service<Actor, { id: string }>()(
  "test/socket/Actor",
) {}

/** Resolves the caller from the `x-user` header: anyone, `anon` without one. */
const AnyCaller = Brick.Middleware({
  provides: Actor,
  resolve: ({ request }) =>
    Effect.succeed({ id: request.headers.get("x-user") ?? "anon" }),
});

class TooLong extends Schema.TaggedError<TooLong>()(
  "TooLong",
  { message: Schema.String, details: Schema.optional(Schema.Unknown) },
  { httpApiStatus: 422 },
) {}

const contract = chatContract<{ say: string }>("/v2/chat/live");
const startOne = (service: Brick.Service<any, any, any>) =>
  start({ services: [service] });

function echo() {
  const service = Brick.Service("chat");
  service.socket({
    name: "live",
    input: { say: Schema.String },
    output: { message: Schema.String },
    allowMissingOrigin: true,
    handlers: { say: ({ input, socket }) => socket.send("message", input) },
  });
  return startOne(service);
}

it("round trips through a real listener", async () => {
  const api = createBrickClient({ baseUrl: echo(), contract });
  const live = api.chat.live.connect();
  const received = new Promise<string>((resolve) =>
    live.on("message", resolve),
  );
  await live.ready;
  live.send("say", "hello");
  expect(await received).toBe("hello");
  live.close();
  expect(() => live.send("say", "again")).toThrow(BrickSocketError);
});

it("decodes input and encodes output through their Schemas", async () => {
  const service = Brick.Service("chat");
  service.socket({
    name: "live",
    input: { when: Schema.Date },
    output: { message: Schema.String },
    allowMissingOrigin: true,
    handlers: {
      when: ({ input, socket }) =>
        socket.send("message", `${input instanceof Date}:${input.getTime()}`),
    },
  });
  const ws = await open(startOne(service) + "/v2/chat/live");
  const reply = message(ws);
  ws.send(JSON.stringify({ event: "when", data: new Date(5).toISOString() }));
  expect(await reply).toEqual({ event: "message", data: "true:5" });
});

it("sends a declared handler error to the client and keeps the connection open", async () => {
  const service = Brick.Service("chat");
  service.socket({
    name: "live",
    input: { say: Schema.String },
    output: { message: Schema.String },
    allowMissingOrigin: true,
    errors: [TooLong],
    handlers: {
      say: ({ input, socket }) =>
        input === "crash"
          ? Effect.fail(new Error("private failure"))
          : input.length > 3
            ? Effect.fail(
                new TooLong({ message: "Too long", details: { max: 3 } }),
              )
            : socket.send("message", input),
    },
  });
  const api = createBrickClient({
    baseUrl: startOne(service),
    contract: contract as unknown as {
      chat: {
        live: BrickClientSocket<
          { say: string },
          { message: string },
          Record<"TOO_LONG", { message: string }>
        >;
      };
    },
  });
  const live = api.chat.live.connect({ reconnect: false });
  const failed = new Promise<any>((resolve) => live.onHandlerError(resolve));
  const received = new Promise((resolve) => live.on("message", resolve));
  const closed = new Promise((resolve) =>
    live.onClose(({ code }) => resolve(code)),
  );
  await live.ready;
  live.send("say", "too long");
  expect(await failed).toMatchObject({
    name: "ActionExecutionError",
    event: "say",
    code: "TOO_LONG",
    message: "Too long",
    status: 422,
    details: { max: 3 },
  });
  live.send("say", "ok");
  expect(await received).toBe("ok");
  expect(live.status).toBe("open");
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    live.send("say", "crash");
    expect(await closed).toBe(1011);
  } finally {
    log.mockRestore();
  }
});

it("answers a declared error, failed or thrown", async () => {
  const service = Brick.Service("chat");
  service.socket({
    name: "live",
    input: { say: Schema.String },
    output: { message: Schema.String },
    allowMissingOrigin: true,
    errors: [TooLong],
    handlers: {
      say: ({ input }) => {
        const error = new TooLong({
          message: "Core says no",
          details: { max: 3 },
        });
        return input === "die" ? Effect.die(error) : Effect.fail(error);
      },
    },
  });
  const live = createBrickClient({
    baseUrl: startOne(service),
    contract: contract as unknown as {
      chat: {
        live: BrickClientSocket<
          { say: string },
          { message: string },
          Record<"TOO_LONG", { message: string }>
        >;
      };
    },
  }).chat.live.connect({ reconnect: false });
  const failures: any[] = [];
  live.onHandlerError((error) => failures.push(error));
  await live.ready;
  live.send("say", "fail");
  live.send("say", "die");
  await waitFor(() => failures.length === 2);
  for (const error of failures)
    expect(error).toMatchObject({
      name: "ActionExecutionError",
      event: "say",
      code: "TOO_LONG",
      message: "Core says no",
      status: 422,
      details: { max: 3 },
    });
});

it("closes on an error code the socket does not declare, and logs it", async () => {
  const service = Brick.Service("chat");
  service.socket({
    name: "live",
    input: { say: Schema.String },
    output: { message: Schema.String },
    allowMissingOrigin: true,
    handlers: {
      say: ({ input }) =>
        input === "standard"
          ? Effect.fail(new Brick.Forbidden())
          : // As a nested action's own code would arrive.
            Effect.fail(
              new Brick.BrickError({
                code: "HTTP_ERROR",
                message: "Upstream failed",
                status: 502,
              }),
            ),
    },
  });
  const live = createBrickClient({
    baseUrl: startOne(service),
    contract,
  }).chat.live.connect({ reconnect: false });
  const failed = new Promise<any>((resolve) => live.onHandlerError(resolve));
  const closed = new Promise((resolve) =>
    live.onClose(({ code }) => resolve(code)),
  );
  await live.ready;
  // A standard code is part of every socket's errors.
  live.send("say", "standard");
  expect(await failed).toMatchObject({ event: "say", code: "FORBIDDEN" });
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    live.send("say", "other");
    expect(await closed).toBe(1011);
    expect(JSON.stringify(log.mock.calls)).toContain("Upstream failed");
  } finally {
    log.mockRestore();
  }
});

it("closes on a defect in a handler, and keeps it out of the client", async () => {
  const service = Brick.Service("chat");
  service.socket({
    name: "live",
    input: { say: Schema.String },
    output: { message: Schema.String },
    allowMissingOrigin: true,
    handlers: { say: () => Effect.die(new Error("private defect")) },
  });
  const live = createBrickClient({
    baseUrl: startOne(service),
    contract,
  }).chat.live.connect({ reconnect: false });
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    live.onClose(resolve),
  );
  await live.ready;
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    live.send("say", "x");
    const info = await closed;
    expect(info).toEqual({ code: 1011, reason: "Socket handler failed" });
    expect(JSON.stringify(log.mock.calls)).toContain("private defect");
  } finally {
    log.mockRestore();
  }
});

it("rejects the client's join when deciding it fails with an error", async () => {
  const service = Brick.Service("chat");
  service.socket({
    name: "live",
    input: {},
    output: { message: Schema.String },
    allowMissingOrigin: true,
    join: () =>
      Effect.fail(
        new Brick.BrickError({
          code: "FORBIDDEN",
          message: "No access",
          status: 403,
        }),
      ),
    handlers: {},
  });
  const live = createBrickClient({
    baseUrl: startOne(service),
    contract,
  }).chat.live.connect({ reconnect: false });
  await live.ready;
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(live.join("doc:1")).rejects.toBeInstanceOf(BrickSocketError);
  } finally {
    log.mockRestore();
  }
});

it("lets handlers use the services of the app's layer", async () => {
  const service = Brick.Service("chat");
  service.socket({
    name: "live",
    input: { say: Schema.String },
    output: { message: Schema.String },
    allowMissingOrigin: true,
    handlers: {
      say: ({ input, socket }) =>
        Effect.gen(function* () {
          const prefix = yield* Prefix;
          yield* socket.send("message", prefix + input);
        }),
    },
  });
  const ws = await open(
    start({ services: [service], layer: Prefix.layer }) + "/v2/chat/live",
  );
  const reply = message(ws);
  ws.send(JSON.stringify({ event: "say", data: "hi" }));
  expect(await reply).toEqual({ event: "message", data: "layer:hi" });
});

it("resolves the middleware again before every message and refuses once it fails", async () => {
  let active = true;
  let handled = 0;
  const Session = Brick.Middleware({
    provides: Actor,
    error: Brick.Unauthorized,
    resolve: ({ request }) =>
      active && request.headers.get("cookie") === "session=yes"
        ? Effect.succeed({ id: "a" })
        : Effect.fail(new Brick.Unauthorized({ message: "Sign in" })),
  });
  const service = Brick.Service("chat", { middleware: [Session] });
  service.socket({
    name: "live",
    input: { say: Schema.String },
    output: { message: Schema.String },
    allowMissingOrigin: true,
    handlers: {
      say: function* ({ input, socket }) {
        handled++;
        const actor = yield* Actor;
        yield* socket.send("message", `${actor.id}:${input}`);
      },
    },
  });
  const url = startOne(service) + "/v2/chat/live";
  expect(await upgradeStatus(url)).toBe(403);
  const ws = await open(url, { cookie: "session=yes" });
  const response = message(ws);
  ws.send(JSON.stringify({ event: "say", data: "allowed" }));
  expect(await response).toEqual({ event: "message", data: "a:allowed" });
  active = false;
  const ended = closed(ws);
  ws.send(JSON.stringify({ event: "say", data: "refused" }));
  expect(await ended).toBe(1008);
  expect(handled).toBe(1);
});

it("lets a failing guard deny the upgrade and a later message", async () => {
  const banned = new Set(["bad"]);
  let handled = 0;
  const service = Brick.Service("chat", { middleware: [AnyCaller] });
  service.socket({
    name: "live",
    input: { say: Schema.String },
    output: { message: Schema.String },
    allowMissingOrigin: true,
    guard: function* () {
      const actor = yield* Actor;
      if (banned.has(actor.id))
        return yield* new Brick.Forbidden({ message: "Banned" });
    },
    handlers: {
      say: function* ({ input, socket }) {
        handled++;
        yield* socket.send("message", `${(yield* Actor).id}:${input}`);
      },
    },
  });
  const url = startOne(service) + "/v2/chat/live";
  expect(await upgradeStatus(url, { "x-user": "bad" })).toBe(403);
  const ws = await open(url, { "x-user": "fine" });
  const response = message(ws);
  ws.send(JSON.stringify({ event: "say", data: "hi" }));
  expect(await response).toEqual({ event: "message", data: "fine:hi" });
  banned.add("fine");
  const ended = closed(ws);
  ws.send(JSON.stringify({ event: "say", data: "again" }));
  expect(await ended).toBe(1008);
  expect(handled).toBe(1);
});

it("answers 500 when the middleware dies, and logs it", async () => {
  const service = Brick.Service("chat", {
    middleware: [
      Brick.Middleware({
        provides: Actor,
        resolve: () => Effect.die(new Error("broken context")),
      }),
    ],
  });
  service.socket({
    name: "live",
    input: {},
    output: {},
    allowMissingOrigin: true,
    handlers: {},
  });
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await upgradeStatus(startOne(service) + "/v2/chat/live")).toBe(500);
    expect(JSON.stringify(log.mock.calls)).toContain("broken context");
  } finally {
    log.mockRestore();
  }
});

it("checks same-origin, configured origins, and missing origins separately", async () => {
  const service = Brick.Service("chat");
  service.socket({
    name: "live",
    input: {},
    output: {},
    allowedOrigins: ["https://frontend.test"],
    handlers: {},
  });
  const url = startOne(service) + "/v2/chat/live";
  expect(await upgradeStatus(url, { origin: "https://attacker.test" })).toBe(
    403,
  );
  // A sandboxed or privacy-redirected page sends the opaque origin "null".
  expect(await upgradeStatus(url, { origin: "null" })).toBe(403);
  const ws = await open(url, { origin: "https://frontend.test" });
  expect(ws.readyState).toBe(1);
  // A Bun or Node client sends no Origin; a browser always does, so this is no cross-site page.
  const server = await open(url);
  expect(server.readyState).toBe(1);
});

it("refuses a client without an Origin when the socket sets allowMissingOrigin: false", async () => {
  const service = Brick.Service("chat");
  service.socket({
    name: "live",
    input: {},
    output: {},
    allowMissingOrigin: false,
    handlers: {},
  });
  const url = startOne(service) + "/v2/chat/live";
  expect(await upgradeStatus(url)).toBe(403);
  expect(await upgradeStatus(url, { origin: "https://attacker.test" })).toBe(
    403,
  );
  const ws = await open(url, { origin: new URL(url).origin });
  expect(ws.readyState).toBe(1);
});

it("accepts same-origin browsers behind a TLS-terminating proxy", async () => {
  const service = Brick.Service("chat");
  service.socket({ name: "live", input: {}, output: {}, handlers: {} });
  const url = startOne(service) + "/v2/chat/live";
  expect(await upgradeStatus(url, { origin: "https://chat.example.com" })).toBe(
    403,
  );
  const ws = await open(url, {
    origin: "https://chat.example.com",
    "x-forwarded-proto": "https",
    "x-forwarded-host": "chat.example.com",
  });
  expect(ws.readyState).toBe(1);
  expect(
    await upgradeStatus(url, {
      origin: "https://attacker.test",
      "x-forwarded-proto": "https",
      "x-forwarded-host": "chat.example.com",
    }),
  ).toBe(403);
});

for (const [payload, code] of [
  ["not json", 1007],
  [JSON.stringify({ event: "missing", data: "no" }), 1008],
  [JSON.stringify({ event: "say", data: 42 }), 1008],
  [JSON.stringify({ event: "say", data: "no", extra: true }), 1008],
  [new Uint8Array([1, 2]), 1003],
] as const)
  it(`rejects invalid frame ${String(payload)} before dispatch`, async () => {
    const ws = await open(echo() + "/v2/chat/live");
    const ended = closed(ws);
    ws.send(payload);
    expect(await ended).toBe(code);
  });

it("serializes async handlers and cleans up once", async () => {
  const seen: number[] = [];
  let cleanups = 0;
  const service = Brick.Service("chat");
  service.socket({
    name: "live",
    input: { say: Schema.Number },
    output: { message: Schema.Array(Schema.Number) },
    allowMissingOrigin: true,
    handlers: {
      say: ({ input, socket }) =>
        Effect.gen(function* () {
          yield* Effect.sleep(input === 1 ? 20 : 0);
          seen.push(input);
          if (input === 2) yield* socket.send("message", [...seen]);
        }),
    },
    close: () =>
      Effect.sync(() => {
        cleanups++;
      }),
  });
  const app = track(
    Brick.App({ services: [service], docs: false, requestLogging: false }),
  );
  const ws = await open(`http://localhost:${app.listen(0).port}/api/chat/live`);
  const result = message(ws);
  ws.send(JSON.stringify({ event: "say", data: 1 }));
  ws.send(JSON.stringify({ event: "say", data: 2 }));
  expect(await result).toEqual({ event: "message", data: [1, 2] });
  const ended = closed(ws);
  ws.close();
  await ended;
  await app.stop();
  expect(cleanups).toBe(1);
});

it("runs the close hook of connections still open when the app stops", async () => {
  let cleanups = 0;
  const service = Brick.Service("chat");
  service.socket({
    name: "live",
    input: {},
    output: {},
    allowMissingOrigin: true,
    handlers: {},
    close: () =>
      Effect.sync(() => {
        cleanups++;
      }),
  });
  const app = Brick.App({
    services: [service],
    docs: false,
    requestLogging: false,
  });
  await open(`http://localhost:${app.listen(0).port}/api/chat/live`);
  await app.stop();
  expect(cleanups).toBe(1);
});

it("bounds pending messages while a handler is blocked", async () => {
  const gate = Promise.withResolvers<void>();
  const service = Brick.Service("chat");
  service.socket({
    name: "live",
    input: { say: Schema.Number },
    output: {},
    allowMissingOrigin: true,
    handlers: { say: () => Effect.promise(() => gate.promise) },
  });
  const ws = await open(startOne(service) + "/v2/chat/live");
  const ended = closed(ws);
  for (let i = 0; i < 40; i++)
    ws.send(JSON.stringify({ event: "say", data: i }));
  expect(await ended).toBe(1013);
  gate.resolve();
});

it("rejects conflicting routes and declarations", () => {
  const service = Brick.Service("chat");
  const config = { name: "live", input: {}, output: {}, handlers: {} };
  service.socket(config);
  expect(() => service.socket(config)).toThrow(
    `duplicate socket "live" in service "chat"`,
  );
  // An explicit path is relative to the service: `/api/chat/live` again.
  service.socket({ ...config, name: "other", path: "/live" });
  expect(() => Brick.App({ services: [service] })).toThrow(
    "duplicate socket route",
  );
});

it("rejects HTTP route conflicts and dynamic socket paths", () => {
  const service = Brick.Service("chat");
  expect(() =>
    service.socket({
      name: "bad",
      path: "/room/:id",
      input: {},
      output: {},
      handlers: {},
    }),
  ).toThrow("static");
  service.socket({ name: "live", input: {}, output: {}, handlers: {} });
  service.action({
    name: "get",
    path: "/live",
    method: "GET",
    execute: () => Effect.void,
  });
  expect(() => Brick.App({ services: [service], prefix: "/v2" })).toThrow(
    "conflicts with a socket",
  );
});

it("does not start a handler when the middleware resolves after closure", async () => {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const cleaned = Promise.withResolvers<void>();
  let resolutions = 0;
  let handled = 0;
  let cleanups = 0;
  const service = Brick.Service("chat", {
    middleware: [
      Brick.Middleware({
        provides: Actor,
        resolve: () =>
          Effect.gen(function* () {
            if (++resolutions === 2) {
              entered.resolve();
              yield* Effect.promise(() => resume.promise);
            }
            return { id: "a" };
          }),
      }),
    ],
  });
  service.socket({
    name: "live",
    allowMissingOrigin: true,
    input: { say: Schema.String },
    output: {},
    handlers: {
      say: () =>
        Effect.sync(() => {
          handled++;
        }),
    },
    close: () =>
      Effect.sync(() => {
        cleanups++;
        cleaned.resolve();
      }),
  });
  const ws = await open(startOne(service) + "/v2/chat/live");
  ws.send(JSON.stringify({ event: "say", data: "hello" }));
  await entered.promise;
  const ended = closed(ws);
  ws.close();
  await ended;
  await cleaned.promise;
  resume.resolve();
  // Asserts nothing runs: one turn lets a wrongly started handler show up.
  await Bun.sleep(0);
  expect(handled).toBe(0);
  expect(cleanups).toBe(1);
});

it("closes oversized native frames", async () => {
  const ws = await open(echo() + "/v2/chat/live");
  const ended = closed(ws);
  ws.send(JSON.stringify({ event: "say", data: "a".repeat(65536) }));
  expect([1006, 1009]).toContain(await ended);
});

it("lets a handler emit to rooms through its socket", async () => {
  const service = Brick.Service("chat");
  service.socket({
    name: "live",
    input: { say: Schema.String },
    output: { message: Schema.String },
    rooms: () => Effect.succeed(["room:1"]),
    handlers: {
      say: ({ input, socket }) => socket.emit("room:1", "message", input),
    },
  });
  const url = startOne(service) + "/v2/chat/live";
  const [sender, listener] = await Promise.all([open(url), open(url)]);
  const heard = message(listener);
  sender.send(JSON.stringify({ event: "say", data: "hi" }));
  expect(await heard).toEqual({ event: "message", data: "hi" });
});

function roomsApp(maxRooms?: number) {
  const service = Brick.Service("chat", { middleware: [AnyCaller] });
  const live = service.socket({
    name: "live",
    input: {},
    output: { message: Schema.String },
    allowMissingOrigin: true,
    maxRooms,
    rooms: function* () {
      return [`user:${(yield* Actor).id}`];
    },
    join: ({ room }) => Effect.succeed(room.startsWith("doc:")),
    handlers: {},
  });
  return { live, url: startOne(service) };
}
function next(ws: WebSocket, event: string): Promise<unknown> {
  return new Promise((resolve) => {
    const listener = ({ data }: MessageEvent) => {
      const message = JSON.parse(String(data));
      if (message.event !== event) return;
      ws.removeEventListener("message", listener);
      resolve(message.data);
    };
    ws.addEventListener("message", listener);
  });
}
async function joinRaw(ws: WebSocket, room: string) {
  const ack = next(ws, "$join");
  ws.send(JSON.stringify({ event: "$join", data: { room } }));
  return ack;
}

it("joins, emits to, leaves and kicks rooms through the client", async () => {
  const { live, url } = roomsApp();
  const socket = createBrickClient({
    baseUrl: url,
    contract,
  }).chat.live.connect();
  const received: string[] = [];
  socket.on("message", (text) => received.push(text));
  const left = new Promise<[string, string | undefined]>((resolve) =>
    socket.onLeave((room, reason) => resolve([room, reason])),
  );
  await socket.ready;
  await socket.join("doc:Sales Invoice/SINV-1");
  await expect(socket.join("secret:1")).rejects.toHaveProperty(
    "kind",
    "refused",
  );
  await expect(socket.join("no-prefix")).rejects.toHaveProperty(
    "kind",
    "protocol",
  );
  await run(live.emit("doc:Sales Invoice/SINV-1", "message", "doc"));
  await run(live.emit(["user:anon", "team:none"], "message", "user"));
  socket.leave("doc:Sales Invoice/SINV-1");
  await socket.join("doc:2");
  await run(live.emit("doc:Sales Invoice/SINV-1", "message", "after leave"));
  await run(live.kick("doc:2", { reason: "removed" }));
  expect(await left).toEqual(["doc:2", "removed"]);
  await run(live.emit("doc:2", "message", "after kick"));
  await run(live.emit("user:anon", "message", "end"));
  await waitFor(() => received.at(-1) === "end");
  expect(received).toEqual(["doc", "user", "end"]);
  socket.close();
});

it("kicks only connections also in another room", async () => {
  const { live, url } = roomsApp();
  const a = await open(url + "/v2/chat/live", { "x-user": "a" });
  const b = await open(url + "/v2/chat/live", { "x-user": "b" });
  expect(await joinRaw(a, "doc:1")).toEqual({ room: "doc:1", ok: true });
  expect(await joinRaw(b, "doc:1")).toEqual({ room: "doc:1", ok: true });
  const left = next(a, "$left");
  const fromB = next(b, "message");
  await run(live.kick("doc:1", { also: "user:a" }));
  expect(await left).toEqual({ room: "doc:1" });
  const fromA = next(a, "message");
  await run(live.emit("doc:1", "message", "doc"));
  await run(live.emit("user:a", "message", "direct"));
  expect(await fromB).toBe("doc");
  expect(await fromA).toBe("direct");
});

it("refuses joins over the room cap and keeps server rooms", async () => {
  const { live, url } = roomsApp(2);
  const ws = await open(url + "/v2/chat/live");
  expect(await joinRaw(ws, "doc:1")).toEqual({ room: "doc:1", ok: true });
  expect(await joinRaw(ws, "doc:2")).toEqual({ room: "doc:2", ok: false });
  const ack = next(ws, "$leave");
  ws.send(JSON.stringify({ event: "$leave", data: { room: "user:anon" } }));
  expect(await ack).toEqual({ room: "user:anon" });
  const received = next(ws, "message");
  await run(live.emit("user:anon", "message", "still here"));
  expect(await received).toBe("still here");
  const ended = closed(ws);
  ws.send(JSON.stringify({ event: "$join", data: { room: 42 } }));
  expect(await ended).toBe(1008);
});

it("validates emits at the call site and reserves $ event names", async () => {
  const { live } = roomsApp();
  await expect(run(live.emit("bad room", "message", "x"))).rejects.toThrow(
    "Invalid socket room",
  );
  await expect(
    // @ts-expect-error Payloads are checked.
    run(live.emit("doc:1", "message", 42)),
  ).rejects.toThrow("Invalid socket output");
  await expect(
    run(live.emit("doc:1", "message", "a".repeat(65536))),
  ).rejects.toThrow("too large");
  await expect(run(live.kick("doc:1", { also: "nope" }))).rejects.toThrow(
    "Invalid socket room",
  );
  const service = Brick.Service("other");
  expect(() =>
    service.socket({
      name: "live",
      input: { $join: Schema.String },
      output: {},
      handlers: { $join: () => Effect.void },
    }),
  ).toThrow("reserved");
  expect(() =>
    service.socket({
      name: "x",
      input: {},
      output: {},
      maxRooms: 0,
      handlers: {},
    }),
  ).toThrow("maxRooms");
});

it("refuses output its JSON codec cannot encode", async () => {
  const service = Brick.Service("chat");
  const live = service.socket({
    name: "live",
    input: {},
    output: { odd: Schema.Struct({ at: Schema.Unknown }) },
    handlers: {},
  });
  await expect(
    run(live.emit("doc:1", "odd", { at: undefined })),
  ).rejects.toThrow("Invalid socket output");
});

function tokenApp() {
  const seen: { auth: string | null; protocol: string | null }[] = [];
  const Token = Brick.Middleware({
    provides: Actor,
    error: Brick.Unauthorized,
    resolve: ({ request }) =>
      Effect.suspend(() => {
        seen.push({
          auth: request.headers.get("authorization"),
          protocol: request.headers.get("sec-websocket-protocol"),
        });
        const id = request.headers.get("authorization")?.slice(7);
        return id
          ? Effect.succeed({ id })
          : Effect.fail(new Brick.Unauthorized({ message: "Sign in" }));
      }),
  });
  const service = Brick.Service("chat", { middleware: [Token] });
  const live = service.socket({
    name: "live",
    input: { say: Schema.String, crash: Schema.Null },
    output: { message: Schema.String },
    rooms: function* () {
      return [`user:${(yield* Actor).id}`];
    },
    join: () => Effect.succeed(true),
    handlers: {
      say: function* ({ input, socket }) {
        yield* socket.send("message", `${(yield* Actor).id}:${input}`);
      },
      crash: () => Effect.die(new Error("crash")),
    },
  });
  const url = startOne(service);
  const api = createBrickClient({
    baseUrl: url,
    contract: {
      chat: {
        live: contract.chat.live as BrickClientSocket<
          { say: string; crash: null },
          { message: string }
        >,
      },
    },
  });
  return { live, seen, api, url };
}
it("moves a subprotocol token into a bearer header and echoes brick.v1", async () => {
  const { seen, api, url } = tokenApp();
  const ws = new WebSocket(url.replace(/^http/, "ws") + "/v2/chat/live", [
    "brick.v1",
    "brick.token.abc",
  ]);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  expect(ws.protocol).toBe("brick.v1");
  expect(seen[0]).toEqual({ auth: "Bearer abc", protocol: "brick.v1" });
  ws.close();
  // Without a token, a missing Origin keeps the strict default.
  expect(await upgradeStatus(url + "/v2/chat/live")).toBe(403);

  const live = api.chat.live.connect({ token: () => "eyJ.part-1_x" });
  const reply = new Promise((resolve) => live.on("message", resolve));
  await live.ready;
  live.send("say", "hi");
  expect(await reply).toBe("eyJ.part-1_x:hi");
  live.close();

  const padded = api.chat.live.connect({ token: async () => "abc=" });
  await expect(padded.ready).rejects.toThrow("RFC 6455");
  expect(padded.status).toBe("closed");
});

it("reconnects with a fresh token, keeps listeners and rejoins requested rooms", async () => {
  const { live, api } = tokenApp();
  let tokens = 0;
  const socket = api.chat.live.connect({
    token: async () => {
      tokens++;
      return "u1";
    },
    reconnect: { minDelayMs: 5, maxDelayMs: 20 },
  });
  const statuses: string[] = [];
  let sendWhileReconnecting: unknown;
  socket.onStatus((status) => {
    statuses.push(status);
    if (status === "reconnecting")
      try {
        socket.send("say", "offline");
      } catch (error) {
        sendWhileReconnecting = error;
      }
  });
  const received: string[] = [];
  socket.on("message", (text) => received.push(text));
  await socket.ready;
  await socket.join("doc:1");
  await socket.join("doc:2");
  const left = new Promise((resolve) => socket.onLeave(resolve));
  await run(live.kick("doc:2"));
  expect(await left).toBe("doc:2");
  const reconnected = new Promise<void>((resolve) =>
    socket.onReconnect(resolve),
  );
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    socket.send("crash", null);
    await reconnected;
  } finally {
    log.mockRestore();
  }
  const replied = new Promise((resolve) => {
    const off = socket.on("message", (text) => {
      off();
      resolve(text);
    });
  });
  socket.send("say", "after");
  expect(await replied).toBe("u1:after");
  await run(live.emit("doc:1", "message", "doc1"));
  await run(live.emit("doc:2", "message", "doc2"));
  await run(live.emit("user:u1", "message", "end"));
  await waitFor(() => received.at(-1) === "end");
  expect(received).toEqual(["u1:after", "doc1", "end"]);
  expect(tokens).toBe(2);
  expect(statuses).toEqual(["open", "reconnecting", "open"]);
  expect(sendWhileReconnecting).toBeInstanceOf(BrickSocketError);
  socket.close();
  expect(socket.status).toBe("closed");
});

it("stops on policy closes and when reconnect is off", async () => {
  const { api } = tokenApp();
  const refused = api.chat.live.connect({ token: () => "u1" });
  const refusedClose = new Promise((resolve) =>
    refused.onClose(({ code }) => resolve(code)),
  );
  await refused.ready;
  refused.send("say", 42 as never);
  expect(await refusedClose).toBe(1008);
  expect(refused.status).toBe("closed");

  const once = api.chat.live.connect({ token: () => "u1", reconnect: false });
  const onceClose = new Promise((resolve) =>
    once.onClose(({ code }) => resolve(code)),
  );
  await once.ready;
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    once.send("crash", null);
    expect(await onceClose).toBe(1011);
  } finally {
    log.mockRestore();
  }
  expect(once.status).toBe("closed");
});

it("replays what a reconnecting client missed and reports gaps", () =>
  replayScenario());

it("delivers an emit published while a joining client's history is read", async () => {
  const service = Brick.Service("chat");
  const live = service.socket({
    name: "live",
    input: {},
    output: { message: Schema.String },
    allowMissingOrigin: true,
    replay: { keep: 10, maxAgeMs: 60_000 },
    join: () => Effect.succeed(true),
    handlers: {},
  });
  const inner = Brick.localBroker();
  let emitOnce: (() => Promise<unknown>) | undefined;
  const broker: Brick.SocketBroker = {
    ...inner,
    // Emits after the snapshot is taken, before the client is subscribed.
    async history(topic, since, replay) {
      const snapshot = await inner.history!(topic, since, replay);
      await emitOnce?.();
      emitOnce = undefined;
      return snapshot;
    },
  };
  const socket = createBrickClient({
    baseUrl: start({ services: [service], sockets: { broker } }),
    contract: chatContract<{}>("/v2/chat/live"),
  }).chat.live.connect();
  const received: string[] = [];
  socket.on("message", (text) => received.push(text));
  try {
    await socket.ready;
    emitOnce = () => run(live.emit("doc:1", "message", "late"));
    await socket.join("doc:1");
    await Bun.sleep(100);
    expect(received).toEqual(["late"]);
  } finally {
    socket.close();
  }
});

it("holds what a broker delivers while a server room is joined, and drops what came before the join", async () => {
  const service = Brick.Service("chat");
  service.socket({
    name: "live",
    input: {},
    output: { message: Schema.String },
    allowMissingOrigin: true,
    replay: { keep: 10, maxAgeMs: 60_000 },
    rooms: () => Effect.succeed(["lobby:1"]),
    handlers: {},
  });
  const head = Promise.withResolvers<string>();
  let deliver!: Parameters<Brick.SocketBroker["subscribe"]>[1];
  const topic = "chat.live:lobby:1";
  const emit = (n: number) =>
    deliver({
      type: "emit",
      topic,
      frame: JSON.stringify({ event: "message", data: String(n) }),
      seq: `1-${n}`,
    });
  const broker: Brick.SocketBroker = {
    publish() {},
    head: () => head.promise,
    history: () => [],
    subscribe(_topic, listener) {
      deliver = listener;
      return () => {};
    },
  };
  const ws = await open(
    `${start({ services: [service], sockets: { broker } })}/v2/chat/live`,
  );
  const received: string[] = [];
  let first: unknown;
  ws.addEventListener("message", ({ data }: MessageEvent) => {
    const frame = JSON.parse(String(data));
    first ??= frame;
    received.push(frame.event === "message" ? frame.data : frame.event);
  });
  await waitFor(() => deliver !== undefined);
  for (const n of [1, 2, 3, 4]) emit(n);
  head.resolve("1-2");
  await waitFor(() => received.length === 3);
  // Where the room was, marked so that no client takes it for the answer to a join.
  expect(first).toEqual({
    event: "$join",
    data: {
      room: "lobby:1",
      ok: true,
      seq: expect.stringMatching(/^1-2\./),
      assigned: true,
    },
  });
  // Late, from a broker that catches up, then live.
  for (const n of [2, 5]) emit(n);
  deliver({ type: "gap", topic, seq: "1-7" });
  emit(8);
  await waitFor(() => received.length === 6);
  expect(received).toEqual(["$join", "3", "4", "5", "$gap", "8"]);
});

it("kicks from a replay room by another one that nothing was emitted to yet", async () => {
  const service = Brick.Service("chat");
  const live = service.socket({
    name: "live",
    input: {},
    output: {},
    allowMissingOrigin: true,
    replay: { keep: 10, maxAgeMs: 60_000 },
    rooms: () => Effect.succeed(["user:1", "doc:1"]),
    handlers: {},
  });
  const ws = await open(`${start({ services: [service] })}/v2/chat/live`);
  const left: unknown[] = [];
  ws.addEventListener("message", ({ data }: MessageEvent) => {
    const frame = JSON.parse(String(data));
    // The rooms the server put it in come first.
    if (frame.event !== "$join") left.push(frame);
  });
  await run(live.kick("doc:1", { also: "user:1" }));
  await waitFor(() => left.length > 0);
  expect(left).toEqual([{ event: "$left", data: { room: "doc:1" } }]);
});

it("reports a gap to a client whose room expired and was then recreated", async () => {
  const broker = Brick.localBroker();
  const replay = { keep: 10, maxAgeMs: 20 };
  const message = (n: number): Brick.SocketBrokerMessage => ({
    type: "emit",
    topic: "room",
    frame: String(n),
  });
  broker.publish(message(1), replay);
  const since = broker.head!("room") as string;
  await Bun.sleep(40);
  // The sweep empties and forgets the room; a later emit recreates it.
  broker.history!("room", since, replay);
  broker.publish(message(2), replay);
  expect(
    await broker.history!("room", `${since.split("-")[0]}-0`, replay),
  ).toBeUndefined();
});

it("checks replay settings and broker support", () => {
  const service = Brick.Service("chat");
  const config = { name: "live", input: {}, output: {}, handlers: {} };
  expect(() =>
    service.socket({ ...config, replay: { keep: 0, maxAgeMs: 1000 } }),
  ).toThrow("replay");
  service.socket({ ...config, replay: { keep: 10, maxAgeMs: 1000 } });
  expect(() =>
    Brick.App({
      services: [service],
      sockets: { broker: { publish() {}, subscribe: () => () => {} } },
    }),
  ).toThrow("does not support replay");
});

it("doesn't replay a room's messages from before the client could join it", async () => {
  const service = Brick.Service("chat");
  let allowed = false;
  const live = service.socket({
    name: "live",
    input: {},
    output: { message: Schema.String },
    allowMissingOrigin: true,
    replay: { keep: 10, maxAgeMs: 60_000 },
    join: ({ room }) => Effect.succeed(room === "doc:public" || allowed),
    handlers: {},
  });
  const url = startOne(service);
  const ws = new WebSocket(url.replace(/^http/, "ws") + "/v2/chat/live", [
    "brick.v1",
    "brick.token.x",
  ]);
  const frames: any[] = [];
  ws.onmessage = ({ data }) => frames.push(JSON.parse(String(data)));
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  const joined = (room: string) =>
    frames.find((f) => f.event === "$join" && f.data.room === room)?.data;
  const ack = async (room: string) => {
    await waitFor(() => joined(room) !== undefined);
    return joined(room);
  };
  // Any room the client may join tells it the current sequence.
  ws.send(JSON.stringify({ event: "$join", data: { room: "doc:public" } }));
  const { seq } = await ack("doc:public");
  await run(live.emit("doc:private", "message", "before you were allowed in"));
  allowed = true;
  // Neither a sequence signed for another room nor an edited one replays.
  let since = seq;
  for (const attempt of ["other room", "edited"]) {
    if (attempt === "edited") {
      since = frames.find((f) => f.event === "$gap").data.seq;
      since = since.replace(/-\d+\./, "-0.");
    }
    frames.length = 0;
    ws.send(JSON.stringify({ event: "$leave", data: { room: "doc:private" } }));
    ws.send(
      JSON.stringify({ event: "$join", data: { room: "doc:private", since } }),
    );
    expect((await ack("doc:private")).ok).toBe(true);
    expect(frames.find((f) => f.event === "$gap")?.data.room).toBe(
      "doc:private",
    );
  }
  await run(live.emit("doc:private", "message", "after"));
  await waitFor(() => frames.some((f) => f.event === "message"));
  ws.close();
  expect(
    frames.filter((f) => f.event === "message").map((f) => f.data),
  ).toEqual(["after"]);
});

it("signs replay sequences, and refuses an empty secret", async () => {
  const build = () => {
    const service = Brick.Service("chat");
    const live = service.socket({
      name: "live",
      input: {},
      output: { message: Schema.String },
      allowMissingOrigin: true,
      replay: { keep: 10, maxAgeMs: 60_000 },
      join: () => Effect.succeed(true),
      handlers: {},
    });
    return {
      live,
      url: start({ services: [service], sockets: { secret: "s" } }),
    };
  };
  const first = build();
  const ws = await open(first.url + "/v2/chat/live");
  const ack = next(ws, "$join");
  ws.send(JSON.stringify({ event: "$join", data: { room: "doc:1" } }));
  const { seq } = (await ack) as { seq: string };
  expect(seq).toMatch(/^\d+-\d+\.[\w-]{22}$/);
  expect(() => start({ services: [], sockets: { secret: "" } })).toThrow(
    "can't be empty",
  );
});

it("refuses a replayed emit that its room and sequence would push past the frame limit", async () => {
  const service = Brick.Service("chat");
  const live = service.socket({
    name: "live",
    input: {},
    output: { message: Schema.String },
    handlers: {},
    replay: { keep: 10, maxAgeMs: 60_000 },
  });
  // The frame a client receives, with the longest signed sequence there is.
  const seq = `${"9".repeat(20)}-${"9".repeat(20)}.${"x".repeat(22)}`;
  const delivered = (room: string, data: string) =>
    `{"event":"message","data":"${data}","room":${JSON.stringify(room)},"seq":"${seq}"}`;
  const fitting = (room: string) =>
    "a".repeat(
      64 * 1024 - new TextEncoder().encode(delivered(room, "")).length,
    );
  // Each `"` doubles when the room is written into the frame as JSON.
  for (const room of [`doc:${'"'.repeat(196)}`, "doc:1"]) {
    await run(live.emit(room, "message", fitting(room)));
    await expect(
      run(live.emit(room, "message", fitting(room) + "a")),
    ).rejects.toThrow("too large");
  }
});

it("emits { after: tx } when the transaction commits, and drops it when it rolls back", async () => {
  const sent: unknown[] = [];
  const service = Brick.Service("chat");
  const live = service.socket({
    name: "live",
    input: {},
    output: { message: Schema.String },
    handlers: {},
  });
  track(
    Brick.App({
      services: [service],
      requestLogging: false,
      sockets: {
        broker: {
          publish: (message) => void sent.push(message),
          subscribe: () => () => {},
        },
      },
    }),
  );
  const db = {
    transaction: (fn: (tx: object) => Effect.Effect<unknown>) => fn({}),
  };
  await run(
    Brick.runInTransaction(db, (tx) =>
      Effect.gen(function* () {
        yield* live.emit("doc:1", "message", "committed", { after: tx });
        expect(sent).toHaveLength(0);
      }),
    ),
  );
  expect(sent).toHaveLength(1);
  await run(
    Effect.flip(
      Brick.runInTransaction(db, (tx) =>
        live
          .emit("doc:1", "message", "rolled back", { after: tx })
          .pipe(Effect.andThen(Effect.fail("boom"))),
      ),
    ),
  );
  expect(sent).toHaveLength(1);
});

class SessionExpired extends Schema.TaggedError<SessionExpired>()(
  "SessionExpired",
  { message: Schema.String },
  { httpApiStatus: 401 },
) {}

it("denies a guard that succeeds with a verdict, as an old authorize returned one", async () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const verdict of [false, true, null, 0, ""]) {
      const service = Brick.Service("chat");
      service.socket({
        name: "live",
        input: {},
        output: { message: Schema.String },
        allowMissingOrigin: true,
        guard: (() => Effect.succeed(verdict)) as never,
        handlers: {},
      });
      // A defect, never the connection: a guard returning false must not let it open.
      expect(await upgradeStatus(startOne(service) + "/v2/chat/live")).toBe(
        500,
      );
    }
  } finally {
    error.mockRestore();
  }
});

it("denies the upgrade and a later message for a refusal the middleware declared with a 401", async () => {
  let active = true;
  const Session = Brick.Middleware({
    provides: Actor,
    error: SessionExpired,
    resolve: () =>
      active
        ? Effect.succeed({ id: "a" })
        : Effect.fail(new SessionExpired({ message: "Session expired" })),
  });
  const service = Brick.Service("chat", { middleware: [Session] });
  service.socket({
    name: "live",
    input: { say: Schema.String },
    output: { message: Schema.String },
    allowMissingOrigin: true,
    handlers: { say: ({ input, socket }) => socket.send("message", input) },
  });
  const url = startOne(service) + "/v2/chat/live";
  const ws = await open(url);
  active = false;
  const ended = closed(ws);
  ws.send(JSON.stringify({ event: "say", data: "refused" }));
  expect(await ended).toBe(1008);
  expect(await upgradeStatus(url)).toBe(403);
});

it("opens a public socket without the service's middleware", async () => {
  const Never = Brick.Middleware({
    provides: Actor,
    error: Brick.Unauthorized,
    resolve: () => Effect.fail(new Brick.Unauthorized({ message: "Sign in" })),
  });
  const service = Brick.Service("chat", { middleware: [Never] });
  service.socket({
    name: "live",
    public: true,
    input: { say: Schema.String },
    output: { message: Schema.String },
    allowMissingOrigin: true,
    handlers: { say: ({ input, socket }) => socket.send("message", input) },
  });
  service.socket({
    name: "private",
    input: { say: Schema.String },
    output: { message: Schema.String },
    allowMissingOrigin: true,
    handlers: { say: ({ input, socket }) => socket.send("message", input) },
  });
  const base = startOne(service);
  const ws = await open(base + "/v2/chat/live");
  const reply = message(ws);
  ws.send(JSON.stringify({ event: "say", data: "hi" }));
  expect(await reply).toEqual({ event: "message", data: "hi" });
  expect(await upgradeStatus(base + "/v2/chat/private")).toBe(403);
});

it("gives a handler a stable socket id and the rooms of the connection, and calls leave", async () => {
  const log: string[] = [];
  const ids = new Set<string>();
  const service = Brick.Service("presence", { middleware: [AnyCaller] });
  const live = service.socket({
    name: "live",
    input: { ping: Schema.String },
    output: { message: Schema.String },
    allowMissingOrigin: true,
    rooms: function* () {
      return [`user:${(yield* Actor).id}`];
    },
    join: ({ room, socket }) =>
      Effect.sync(() => {
        ids.add(socket.id);
        log.push(`join ${room} [${[...socket.rooms]}]`);
        return room.startsWith("doc:");
      }),
    leave: ({ room, socket }) =>
      Effect.sync(() => {
        ids.add(socket.id);
        log.push(`leave ${room} [${[...socket.rooms]}]`);
      }),
    close: ({ socket }) =>
      Effect.sync(() => {
        ids.add(socket.id);
        log.push(`close [${[...socket.rooms]}]`);
      }),
    handlers: {
      ping: ({ socket }) =>
        Effect.sync(() => {
          ids.add(socket.id);
          log.push(`ping [${[...socket.rooms]}]`);
        }),
    },
  });
  const url = startOne(service);
  const ws = await open(url + "/v2/presence/live", { "x-user": "a" });
  await joinRaw(ws, "doc:1");
  await joinRaw(ws, "doc:2");
  ws.send(JSON.stringify({ event: "ping", data: "x" }));
  const left = next(ws, "$leave");
  ws.send(JSON.stringify({ event: "$leave", data: { room: "doc:1" } }));
  await left;
  const kicked = next(ws, "$left");
  await run(live.kick("doc:2"));
  await kicked;
  await joinRaw(ws, "doc:3");
  ws.close();
  await waitFor(() => log.some((line) => line.startsWith("close")));
  expect(log).toEqual([
    "join doc:1 [user:a]",
    "join doc:2 [user:a,doc:1]",
    "ping [user:a,doc:1,doc:2]",
    "leave doc:1 [user:a,doc:2]",
    "leave doc:2 [user:a]",
    "join doc:3 [user:a]",
    "close [user:a,doc:3]",
  ]);
  // One connection, one id, whichever callback sees it.
  expect(ids.size).toBe(1);
  expect([...ids][0]).toMatch(/^[0-9a-f-]{36}$/);
  const other = await open(url + "/v2/presence/live", { "x-user": "b" });
  other.send(JSON.stringify({ event: "ping", data: "x" }));
  await waitFor(() => log.at(-1) === "ping [user:b]");
  expect(ids.size).toBe(2);
});

it("calls leave for a room whose join finished after the connection closed", async () => {
  const log: string[] = [];
  const present = new Set<string>();
  const service = Brick.Service("presence", { middleware: [AnyCaller] });
  service.socket({
    name: "live",
    input: { ping: Schema.String },
    output: { message: Schema.String },
    allowMissingOrigin: true,
    join: ({ room, socket }) =>
      Effect.promise(() => Bun.sleep(100)).pipe(
        Effect.map(() => {
          present.add(socket.id);
          log.push(`join ${room}`);
          return true;
        }),
      ),
    leave: ({ room, socket }) =>
      Effect.sync(() => {
        present.delete(socket.id);
        log.push(`leave ${room}`);
      }),
    close: ({ socket }) =>
      Effect.sync(() => {
        present.delete(socket.id);
        log.push(`close [${[...socket.rooms]}]`);
      }),
    handlers: { ping: () => Effect.void },
  });
  const ws = await open(startOne(service) + "/v2/presence/live");
  ws.send(JSON.stringify({ event: "$join", data: { room: "room:1" } }));
  await Bun.sleep(20);
  ws.close();
  await waitFor(() => log.includes("leave room:1"));
  expect(log).toEqual(["close []", "join room:1", "leave room:1"]);
  expect(present.size).toBe(0);
});

it("queues the leave of a kick behind the messages the connection sent", async () => {
  const log: string[] = [];
  const service = Brick.Service("presence", { middleware: [AnyCaller] });
  const live = service.socket({
    name: "live",
    input: { slow: Schema.String },
    output: { message: Schema.String },
    allowMissingOrigin: true,
    join: ({ room }) =>
      Effect.sync(() => {
        log.push(`join ${room}`);
        return true;
      }),
    leave: ({ room }) => Effect.sync(() => void log.push(`leave ${room}`)),
    handlers: {
      slow: () =>
        Effect.promise(async () => {
          log.push("slow start");
          await Bun.sleep(80);
          log.push("slow end");
        }),
    },
  });
  const ws = await open(startOne(service) + "/v2/presence/live");
  await joinRaw(ws, "r:1");
  ws.send(JSON.stringify({ event: "slow", data: "x" }));
  await waitFor(() => log.includes("slow start"));
  const kicked = next(ws, "$left");
  await run(live.kick("r:1"));
  await kicked;
  // The re-join is behind the kick's leave, as the connection's messages are in order.
  const again = next(ws, "$join");
  ws.send(JSON.stringify({ event: "$join", data: { room: "r:1" } }));
  await again;
  expect(log).toEqual([
    "join r:1",
    "slow start",
    "slow end",
    "leave r:1",
    "join r:1",
  ]);
});

it("gives a session a leave only when the socket declares one", async () => {
  const base = {
    name: "live",
    input: { ping: Schema.String },
    output: {},
    handlers: { ping: () => Effect.void },
  };
  const connect = (leave?: () => Effect.Effect<void>) =>
    Effect.runPromise(
      defineServiceSocket("s", { ...base, ...(leave && { leave }) }, () =>
        Effect.succeed({}),
      ).connect(
        new Request("http://localhost/"),
      ) as Effect.Effect<SocketSession>,
    );
  expect((await connect()).leave).toBeUndefined();
  expect((await connect(() => Effect.void)).leave).toBeFunction();
});

it("emits and kicks only in the running app when two apps serve the service", async () => {
  const service = Brick.Service("chat");
  const live = service.socket({
    name: "live",
    input: { say: Schema.String, kick: Schema.String },
    output: { message: Schema.String },
    allowMissingOrigin: true,
    rooms: () => Effect.succeed(["doc:1"]),
    handlers: {
      say: ({ input, socket }) => socket.emit("doc:1", "message", input),
      kick: ({ input, socket }) => socket.kick(input),
    },
  });
  const speak = service.action({
    name: "speak",
    input: Schema.Struct({ text: Schema.String }),
    execute: ({ input }) => live.emit("doc:1", "message", input.text),
  });
  const [a, b] = [startOne(service), startOne(service)];
  const [inA, inB] = [
    await open(`${a}/v2/chat/live`),
    await open(`${b}/v2/chat/live`),
  ];
  const heard = { a: [] as string[], b: [] as string[] };
  inA.onmessage = ({ data }) => heard.a.push(JSON.parse(String(data)).data);
  inB.onmessage = ({ data }) => heard.b.push(JSON.parse(String(data)).data);

  inA.send(JSON.stringify({ event: "say", data: "from a's socket" }));
  await waitFor(() => heard.a.length === 1);
  await fetch(`${b}/v2/chat/speak`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "from b's action" }),
  });
  await waitFor(() => heard.b.length === 1);
  expect(heard).toEqual({ a: ["from a's socket"], b: ["from b's action"] });

  // `a` kicks its own connection out of the room, so `b` still hears the next one.
  inA.send(JSON.stringify({ event: "kick", data: "doc:1" }));
  await waitFor(() => heard.a.length === 2);
  // Code that runs in neither app reaches both.
  await run(speak.run({ text: "to all" }));
  await waitFor(() => heard.b.length === 2);
  expect(heard.b).toEqual(["from b's action", "to all"]);
  expect(heard.a).toEqual(["from a's socket", { room: "doc:1" } as never]);
});

/** A `chat.live` socket with replay by default, and its client: `drop()` ends the connection, runs `away`, and resolves once the client is back. */
async function reconnecting(
  config: Record<string, unknown> = {},
  sockets?: Brick.SocketsOptions,
) {
  const service = Brick.Service("chat");
  const live = service.socket({
    name: "live",
    input: { crash: Schema.Null },
    output: { message: Schema.String },
    allowMissingOrigin: true,
    replay: { keep: 50, maxAgeMs: 60_000 },
    join: () => Effect.succeed(true),
    handlers: { crash: () => Effect.die(new Error("crash")) },
    ...config,
  });
  let before: (() => Promise<unknown>) | undefined;
  const socket = createBrickClient({
    baseUrl: start({ services: [service], ...(sockets ? { sockets } : {}) }),
    contract: chatContract<{ crash: null }>("/v2/chat/live"),
  }).chat.live.connect({
    reconnect: { minDelayMs: 5, maxDelayMs: 20 },
    token: async () => {
      await before?.();
      return "t";
    },
  });
  const received: string[] = [];
  const gaps: string[] = [];
  const closes: number[] = [];
  socket.on("message", (text) => received.push(text));
  socket.onGap((room) => gaps.push(room));
  socket.onClose(({ code }) => closes.push(code));
  await socket.ready;
  const drop = async (away?: () => Promise<unknown>) => {
    before = away;
    const back = new Promise<void>((resolve) => {
      const off = socket.onReconnect(() => {
        off();
        resolve();
      });
    });
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      socket.send("crash", null);
      await back;
    } finally {
      log.mockRestore();
    }
  };
  return { live, socket, received, gaps, closes, drop };
}

const manyRooms = Array.from({ length: 40 }, (_, i) => `doc:${i}`);

it("joins more rooms at once than the server queues frames", async () => {
  const { socket, closes } = await reconnecting({
    join: () => Effect.as(Effect.sleep(1), true),
  });
  await Promise.all(manyRooms.map((room) => socket.join(room)));
  expect(closes).toEqual([]);
  socket.close();
});

it("rejoins more rooms than the server queues frames after a reconnect", async () => {
  let joined = 0;
  const { socket, closes, drop } = await reconnecting({
    join: () =>
      Effect.sleep(1).pipe(
        Effect.map(() => {
          joined++;
          return true;
        }),
      ),
  });
  for (const room of manyRooms) await socket.join(room);
  await drop();
  await waitFor(() => joined >= 2 * manyRooms.length || closes.length > 1);
  expect(closes).toEqual([1011]);
  socket.close();
});

it("stays closed when onError closes the client", async () => {
  const socket = createBrickClient({
    baseUrl: echo(),
    contract,
  }).chat.live.connect({
    token: async () => {
      throw new Error("signed out");
    },
  });
  await new Promise<void>((resolve) =>
    socket.onError(() => {
      socket.close();
      resolve();
    }),
  );
  await Bun.sleep(0);
  expect(socket.status).toBe("closed");
});

it("replays what was missed when the app joins again in onStatus", async () => {
  const { live, socket, received, gaps, drop } = await reconnecting();
  await socket.join("doc:1");
  let again: Promise<void> | undefined;
  socket.onStatus((status) => {
    if (status === "open") again = socket.join("doc:1");
  });
  await run(live.emit("doc:1", "message", "before"));
  await waitFor(() => received.length === 1);
  await drop(() => run(live.emit("doc:1", "message", "missed")));
  await again;
  await run(live.emit("doc:1", "message", "after"));
  await waitFor(() => received.at(-1) === "after");
  expect(received).toEqual(["before", "missed", "after"]);
  expect(gaps).toEqual([]);
  socket.close();
});

it("reports a gap for a joined room that is also a server room, only when it missed something", async () => {
  const { live, socket, received, gaps, drop } = await reconnecting({
    rooms: () => Effect.succeed(["doc:1"]),
  });
  await socket.join("doc:1");
  // Nothing was sent to the room yet: the join's answer says where it was.
  await drop(() => run(live.emit("doc:1", "message", "missed")));
  await socket.join("doc:1");
  expect(gaps).toEqual(["doc:1"]);
  await drop(() => run(live.emit("doc:2", "message", "elsewhere")));
  await socket.join("doc:1");
  expect(gaps).toEqual(["doc:1"]);
  await run(live.emit("doc:1", "message", "after"));
  await waitFor(() => received.length > 0);
  expect(received).toEqual(["after"]);
  socket.close();
});

it("reports a gap for a server room that had no message before the drop", async () => {
  const { live, socket, received, gaps, drop } = await reconnecting({
    rooms: () => Effect.succeed(["user:1"]),
  });
  // A round trip, so the client has heard of its room.
  await socket.join("doc:1");
  await drop(() => run(live.emit("user:1", "message", "missed")));
  await waitFor(() => gaps.length > 0);
  await run(live.emit("user:1", "message", "after"));
  await waitFor(() => received.length > 0);
  expect({ received, gaps }).toEqual({ received: ["after"], gaps: ["user:1"] });
  socket.close();
});

it("settles a join by its own answer after a leave", async () => {
  let joins = 0;
  const { socket } = await reconnecting({
    join: () => Effect.sync(() => ++joins === 1),
  });
  const first = socket.join("doc:1");
  socket.leave("doc:1");
  const second = socket.join("doc:1");
  await expect(first).rejects.toHaveProperty("kind", "refused");
  await expect(second).rejects.toHaveProperty("kind", "refused");
  expect(joins).toBe(2);
  socket.close();
});

it("reports no gap for a room that was left with a message on its way", async () => {
  const seq = (n: number) => `1-${n}.${"x".repeat(22)}`;
  const room = "doc:1";
  const server = Bun.serve({
    port: 0,
    fetch: (request, bun) =>
      bun.upgrade(request) ? undefined : new Response(null, { status: 400 }),
    websocket: {
      message(ws, text) {
        const { event } = JSON.parse(String(text));
        const send = (frame: object) => ws.send(JSON.stringify(frame));
        if (event === "$join") {
          send({ event, data: { room, ok: true, seq: seq(1) } });
          return;
        }
        // Both were sent before the server read the leave.
        send({ event: "message", data: "late", room, seq: seq(2) });
        send({ event: "$gap", data: { room, seq: seq(3) } });
        send({ event, data: { room } });
        ws.close(1011);
      },
    },
  });
  const socket = createBrickClient({
    baseUrl: `http://localhost:${server.port}`,
    contract,
  }).chat.live.connect({ reconnect: { minDelayMs: 5, maxDelayMs: 20 } });
  try {
    const gaps: string[] = [];
    socket.onGap((left) => gaps.push(left));
    await socket.ready;
    await socket.join(room);
    const back = new Promise<void>((resolve) => socket.onReconnect(resolve));
    socket.leave(room);
    await back;
    expect(gaps).toEqual([]);
  } finally {
    socket.close();
    await server.stop(true);
  }
});

it("delivers every message of a broker whose sequences are above 2^53", async () => {
  let last = 2n ** 53n;
  const inner = Brick.localBroker();
  const broker: Brick.SocketBroker = {
    ...inner,
    publish: (message) =>
      inner.publish(
        message.type === "emit" ? { ...message, seq: `${++last}-0` } : message,
      ),
    head: () => `${last}-0`,
    history: () => [],
  };
  const { live, socket, received } = await reconnecting({}, { broker });
  await socket.join("doc:1");
  for (const text of ["1", "2", "3"])
    await run(live.emit("doc:1", "message", text));
  await waitFor(() => received.at(-1) === "3");
  expect(received).toEqual(["1", "2", "3"]);
  socket.close();
});
