import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Context, Effect, Layer, Schema } from "effect";
import * as Brick from "../src";
import { closed, openSocket as open, waitFor } from "./socket-helpers";

afterEach(Brick.resetGlobalRegistry);

class Actor extends Context.Service<Actor, { token: string; n: number }>()(
  "test/raw-socket/Actor",
) {}

/** The response a WebSocket upgrade of `url` is answered with. */
function upgrade(url: string, headers: Record<string, string> = {}) {
  return fetch(url, {
    headers: {
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      ...headers,
    },
  });
}
const next = (ws: WebSocket) =>
  new Promise<unknown>((resolve) =>
    ws.addEventListener("message", ({ data }) => resolve(data), { once: true }),
  );

// A non-forced stop would wait for the open sockets, so these stop at once.
const apps: ReturnType<typeof Brick.App>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop(true);
});

function start(
  service: Brick.Service<any, any, any>,
  options: Partial<Brick.AppOptions> = {},
  tracked = true,
) {
  const app = Brick.App({
    services: [service],
    docs: false,
    requestLogging: false,
    ...options,
  });
  if (tracked) apps.push(app);
  app.listen(0);
  return { app, url: `http://localhost:${app.server!.port}` };
}

const log = <A>(into: A[], value: A) =>
  Effect.sync(() => void into.push(value));

describe("raw sockets", () => {
  it("delivers frames exactly as the client sent them", async () => {
    const service = Brick.Service("calls");
    const frames: (string | Uint8Array)[] = [];
    service.rawSocket({
      name: "feed",
      message: ({ data }) => log(frames, data),
    });
    const { url } = start(service);
    const ws = await open(`${url}/api/calls/feed`);
    ws.send("123");
    ws.send('{ "a" :  1 }');
    ws.send(new Uint8Array([1, 2, 3]));
    await waitFor(() => frames.length === 3);
    expect(frames[0]).toBe("123");
    expect(frames[1]).toBe('{ "a" :  1 }');
    expect(frames[2]).toBeInstanceOf(Uint8Array);
    expect([...(frames[2] as Uint8Array)]).toEqual([1, 2, 3]);
  });

  it("serves a Twilio-shaped stream from a plain WebSocket, keeping state", async () => {
    const service = Brick.Service("calls");
    const events: string[] = [];
    service.rawSocket({
      name: "media",
      path: "/twilio",
      parse: (raw) =>
        JSON.parse(String(raw)) as { event: string; start?: { sid: string } },
      state: () => Effect.succeed({ sid: "", media: 0 }),
      open: () => log(events, "open"),
      message: ({ data, socket }) =>
        Effect.gen(function* () {
          if (data.event === "start") socket.state.sid = data.start!.sid;
          if (data.event === "media") socket.state.media++;
          if (data.event === "stop")
            yield* socket.send(JSON.stringify(socket.state));
        }),
      close: ({ socket }) => log(events, `close ${socket.state.media}`),
    });
    const { url } = start(service);
    const ws = await open(`${url}/api/calls/twilio`);
    expect(ws.protocol).toBe("");
    const reply = next(ws);
    for (const frame of [
      { event: "connected", protocol: "Call", version: "1.0.0" },
      { event: "start", start: { sid: "MZ1" } },
      { event: "media" },
      { event: "media" },
      { event: "stop" },
    ])
      ws.send(JSON.stringify(frame));
    expect(JSON.parse(String(await reply))).toEqual({ sid: "MZ1", media: 2 });
    ws.close();
    await waitFor(() => events.includes("close 2"));
    expect(events).toEqual(["open", "close 2"]);
  });

  it("refuses an upgrade the guard turns down, and browser origins", async () => {
    const service = Brick.Service("calls", {
      middleware: [
        Brick.Middleware({
          provides: Actor,
          resolve: ({ request }) =>
            Effect.succeed({
              token: request.headers.get("x-token") ?? "",
              n: 0,
            }),
        }),
      ],
    });
    service.rawSocket({
      name: "feed",
      guard: function* () {
        if ((yield* Actor).token !== "ok")
          return yield* new Brick.Forbidden({ message: "No token" });
      },
      message: () => Effect.void,
    });
    service.rawSocket({
      name: "open",
      allowedOrigins: ["https://app.example"],
      message: () => Effect.void,
    });
    const { url } = start(service);
    expect((await upgrade(`${url}/api/calls/feed`)).status).toBe(403);
    await open(`${url}/api/calls/feed`, { "x-token": "ok" });
    const browser = { origin: "https://evil.example" };
    expect((await upgrade(`${url}/api/calls/open`, browser)).status).toBe(403);
    await open(`${url}/api/calls/open`, { origin: "https://app.example" });
    await open(`${url}/api/calls/open`);
  });

  it("lets a handler read the Actor, and refuses an upgrade the middleware turns down", async () => {
    const service = Brick.Service("calls", {
      middleware: [
        Brick.Middleware({
          provides: Actor,
          error: Brick.Unauthorized,
          resolve: ({ request }) => {
            const token = request.headers.get("x-token");
            return token
              ? Effect.succeed({ token, n: 0 })
              : Effect.fail(new Brick.Unauthorized({ message: "Sign in" }));
          },
        }),
      ],
    });
    const seen: string[] = [];
    service.rawSocket({
      name: "feed",
      guard: function* () {
        yield* Actor;
      },
      message: function* () {
        seen.push((yield* Actor).token);
      },
    });
    const { url } = start(service);
    expect((await upgrade(`${url}/api/calls/feed`)).status).toBe(403);
    const ws = await open(`${url}/api/calls/feed`, { "x-token": "t1" });
    ws.send("x");
    await waitFor(() => seen.length === 1);
    expect(seen).toEqual(["t1"]);
  });

  it("answers 403 to any Origin by default", async () => {
    const service = Brick.Service("calls");
    service.rawSocket({ name: "feed", message: () => Effect.void });
    const { url } = start(service);
    const refused = await upgrade(`${url}/api/calls/feed`, { origin: url });
    expect(refused.status).toBe(403);
  });

  it("resolves the middleware once, at the upgrade", async () => {
    let resolved = 0;
    const service = Brick.Service("calls", {
      middleware: [
        Brick.Middleware({
          provides: Actor,
          resolve: () => Effect.sync(() => ({ token: "", n: ++resolved })),
        }),
      ],
    });
    const seen: number[] = [];
    service.rawSocket({
      name: "feed",
      message: function* () {
        seen.push((yield* Actor).n);
      },
    });
    const { url } = start(service);
    const ws = await open(`${url}/api/calls/feed`);
    for (let i = 0; i < 3; i++) ws.send("x");
    await waitFor(() => seen.length === 3);
    expect(seen).toEqual([1, 1, 1]);
    expect(resolved).toBe(1);
  });

  describe("frames", () => {
    function checked() {
      const service = Brick.Service("calls");
      const got: unknown[] = [];
      service.rawSocket({
        name: "schema",
        schema: Schema.Struct({ n: Schema.Number }),
        message: ({ data }) => log(got, data.n),
      });
      service.rawSocket({
        name: "decoded",
        schema: Schema.Struct({ at: Schema.Date }),
        message: ({ data }) => log(got, data.at.getTime()),
      });
      service.rawSocket({
        name: "parse",
        parse(raw) {
          if (typeof raw !== "string") throw new Error("text only");
          return raw.toUpperCase();
        },
        message: ({ data }) => log(got, data),
      });
      service.rawSocket({
        name: "small",
        maxPayloadBytes: 10,
        message: ({ data }) => log(got, data),
      });
      service.rawSocket({
        name: "big",
        maxPayloadBytes: 200_000,
        message: ({ data }) => log(got, (data as string).length),
      });
      service.rawSocket({
        name: "default",
        message: ({ data }) => log(got, data),
      });
      return { ...start(service), got };
    }

    it("checks JSON text against schema: 1007 invalid, 1003 binary", async () => {
      const { url, got } = checked();
      const ws = await open(`${url}/api/calls/schema`);
      ws.send('{ "n": 1 }');
      await waitFor(() => got.length === 1);
      expect(got).toEqual([1]);
      const code = closed(ws);
      ws.send('{"n":"x"}');
      expect(await code).toBe(1007);
      const binary = await open(`${url}/api/calls/schema`);
      const binaryCode = closed(binary);
      binary.send(new Uint8Array([1]));
      expect(await binaryCode).toBe(1003);
      const text = await open(`${url}/api/calls/schema`);
      const textCode = closed(text);
      text.send("not json");
      expect(await textCode).toBe(1007);
      expect(got).toEqual([1]);
    });

    it("decodes through the schema, as a Brick socket's payloads are", async () => {
      const { url, got } = checked();
      const ws = await open(`${url}/api/calls/decoded`);
      ws.send(JSON.stringify({ at: new Date(5).toISOString() }));
      await waitFor(() => got.length === 1);
      expect(got).toEqual([5]);
    });

    it("closes 1007 when parse throws", async () => {
      const { url, got } = checked();
      const ws = await open(`${url}/api/calls/parse`);
      ws.send("abc");
      await waitFor(() => got.length === 1);
      expect(got).toEqual(["ABC"]);
      const code = closed(ws);
      ws.send(new Uint8Array([1]));
      expect(await code).toBe(1007);
    });

    it("closes 1009 over a route's own limit, though the server allows more", async () => {
      const { url, got } = checked();
      const small = await open(`${url}/api/calls/small`);
      const smallCode = closed(small);
      small.send("x".repeat(11));
      expect(await smallCode).toBe(1009);
      const big = await open(`${url}/api/calls/big`);
      big.send("x".repeat(100_000));
      await waitFor(() => got.includes(100_000));
      // The default 64 KiB holds even though another route raised the server's limit.
      const plain = await open(`${url}/api/calls/default`);
      const plainCode = closed(plain);
      plain.send("x".repeat(100_000));
      expect(await plainCode).toBe(1009);
    });

    it("delivers a frame between 1 MiB and a raised maxPayloadBytes", async () => {
      const service = Brick.Service("calls");
      const got: number[] = [];
      service.rawSocket({
        name: "big",
        maxPayloadBytes: 4 * 1024 * 1024,
        message: ({ data }) => log(got, (data as string).length),
      });
      const { url } = start(service);
      const ws = await open(`${url}/api/calls/big`);
      ws.send("x".repeat(1_500_000));
      await waitFor(() => got.includes(1_500_000));
    });
  });

  describe("preAuth", () => {
    function guarded() {
      const service = Brick.Service("calls");
      const seen: unknown[] = [];
      service.rawSocket({
        name: "feed",
        state: () => Effect.succeed({ user: "" }),
        preAuth: {
          timeoutMs: 200,
          message: ({ data, socket }) =>
            data === "token:ok"
              ? socket.authenticate({ user: "u1" })
              : socket.close(1008, "bad auth"),
        },
        message: ({ data, socket }) =>
          Effect.gen(function* () {
            seen.push(data);
            yield* socket.send(`${socket.authenticated}:${socket.state.user}`);
          }),
      });
      return { ...start(service), seen };
    }

    it("hands frames to message once authenticated, including ones already queued", async () => {
      const { url, seen } = guarded();
      const ws = await open(`${url}/api/calls/feed`);
      const reply = next(ws);
      ws.send("token:ok");
      ws.send("hello");
      expect(await reply).toBe("true:u1");
      expect(seen).toEqual(["hello"]);
    });

    it("closes 1008 on a bad first frame, which never reaches message", async () => {
      const { url, seen } = guarded();
      const ws = await open(`${url}/api/calls/feed`);
      const code = closed(ws);
      ws.send("hello");
      expect(await code).toBe(1008);
      expect(seen).toEqual([]);
    });

    it("closes 1008 when nothing authenticates within the deadline", async () => {
      const { url } = guarded();
      const ws = await open(`${url}/api/calls/feed`);
      const started = Date.now();
      expect(await closed(ws)).toBe(1008);
      expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    });

    it("does not close an authenticated socket at the deadline", async () => {
      const { url } = guarded();
      const ws = await open(`${url}/api/calls/feed`);
      ws.send("token:ok");
      await Bun.sleep(350);
      const reply = next(ws);
      ws.send("still here");
      expect(await reply).toBe("true:u1");
    });
  });

  describe("maxConnections", () => {
    it("answers 503 over the cap and frees the slot at close", async () => {
      const service = Brick.Service("calls");
      const handle = service.rawSocket({
        name: "feed",
        maxConnections: 1,
        message: () => Effect.void,
      });
      const { url } = start(service);
      expect(handle.max).toBe(1);
      const first = await open(`${url}/api/calls/feed`);
      expect(handle.live).toBe(1);
      const over = await upgrade(`${url}/api/calls/feed`);
      expect(over.status).toBe(503);
      first.close();
      await waitFor(() => handle.live === 0);
      await open(`${url}/api/calls/feed`);
      expect(handle.live).toBe(1);
    });

    it("counts an upgrade from its start, and frees the slot when it is refused", async () => {
      const service = Brick.Service("calls");
      const entered = Promise.withResolvers<void>();
      const refuse = Promise.withResolvers<void>();
      service.rawSocket({
        name: "feed",
        maxConnections: 1,
        guard: () =>
          Effect.gen(function* () {
            entered.resolve();
            yield* Effect.promise(() => refuse.promise);
            return yield* new Brick.Forbidden({ message: "Refused" });
          }),
        message: () => Effect.void,
      });
      const { url } = start(service);
      const first = upgrade(`${url}/api/calls/feed`);
      await entered.promise;
      expect((await upgrade(`${url}/api/calls/feed`)).status).toBe(503);
      refuse.resolve();
      expect((await first).status).toBe(403);
      // The refused upgrade released its slot.
      expect((await upgrade(`${url}/api/calls/feed`)).status).toBe(403);
    });
  });

  describe("errors", () => {
    it("logs and closes 1011 when a callback fails", async () => {
      const error = spyOn(console, "error").mockImplementation(() => {});
      try {
        const service = Brick.Service("calls");
        service.rawSocket({
          name: "feed",
          message: () => Effect.die(new Error("boom")),
        });
        const { url } = start(service);
        const ws = await open(`${url}/api/calls/feed`);
        const code = closed(ws);
        ws.send("x");
        expect(await code).toBe(1011);
        expect(error).toHaveBeenCalled();
      } finally {
        error.mockRestore();
      }
    });

    it("treats a callback that throws as a failure too", async () => {
      const error = spyOn(console, "error").mockImplementation(() => {});
      try {
        const service = Brick.Service("calls");
        service.rawSocket({
          name: "feed",
          message() {
            throw new Error("boom");
          },
        });
        const { url } = start(service);
        const ws = await open(`${url}/api/calls/feed`);
        const code = closed(ws);
        ws.send("x");
        expect(await code).toBe(1011);
      } finally {
        error.mockRestore();
      }
    });

    it("calls the error hook, and stays open on 'continue'", async () => {
      const service = Brick.Service("calls");
      const seen: [Brick.RawSocketPhase, string][] = [];
      service.rawSocket({
        name: "feed",
        message: ({ data, socket }) =>
          data === "boom"
            ? Effect.fail(new Error("boom"))
            : Effect.asVoid(socket.send(`got ${data}`)),
        error: ({ error, phase }) =>
          Effect.sync(() => {
            seen.push([phase, (error as Error).message]);
            return "continue" as const;
          }),
      });
      const { url } = start(service);
      const ws = await open(`${url}/api/calls/feed`);
      ws.send("boom");
      const reply = next(ws);
      ws.send("ok");
      expect(await reply).toBe("got ok");
      expect(seen).toEqual([["message", "boom"]]);
    });

    it("closes 1011 after a hook that does not continue", async () => {
      const service = Brick.Service("calls");
      const phases: Brick.RawSocketPhase[] = [];
      service.rawSocket({
        name: "feed",
        open: () => Effect.fail(new Error("open failed")),
        message: () => Effect.void,
        error: ({ phase }) => log(phases, phase),
      });
      const { url } = start(service);
      const ws = await open(`${url}/api/calls/feed`);
      expect(await closed(ws)).toBe(1011);
      expect(phases).toEqual(["open"]);
    });
  });

  describe("drain", () => {
    function echoApp(options: { drainTimeoutMs?: number } = {}) {
      const service = Brick.Service("calls");
      const events: string[] = [];
      const handle = service.rawSocket({
        name: "feed",
        maxConnections: 5,
        message: ({ data, socket }) =>
          Effect.asVoid(socket.send(`echo ${data}`)),
        close: () => log(events, "close"),
      });
      const app = Brick.App({
        services: [service],
        docs: false,
        requestLogging: false,
        ...options,
      });
      apps.push(app);
      app.listen(0);
      return {
        app,
        handle,
        events,
        url: `http://localhost:${app.server!.port}`,
      };
    }

    it("reports its routes", async () => {
      const { app, url } = echoApp();
      expect(app.rawSockets()).toEqual({
        draining: false,
        live: 0,
        max: 5,
        routes: [
          {
            service: "calls",
            name: "feed",
            path: "/api/calls/feed",
            live: 0,
            max: 5,
          },
        ],
      });
      await open(`${url}/api/calls/feed`);
      expect(app.rawSockets().live).toBe(1);
      expect(app.rawSockets().routes[0]!.live).toBe(1);
      await app.stop(true);
    });

    it("refuses new upgrades, keeps serving the open socket and HTTP, then stops once it closes", async () => {
      const { app, events, url } = echoApp();
      const ws = await open(`${url}/api/calls/feed`);
      let reply = next(ws);
      ws.send("one");
      expect(await reply).toBe("echo one");

      let stopped = false;
      const stopping = app.stop().then(() => (stopped = true));
      await waitFor(() => app.rawSockets().draining);
      const refused = await upgrade(`${url}/api/calls/feed`);
      expect(refused.status).toBe(503);
      expect(refused.headers.get("retry-after")).toBe("1");
      expect((await fetch(`${url}/_health`)).status).toBe(200);
      reply = next(ws);
      ws.send("two");
      expect(await reply).toBe("echo two");
      expect(stopped).toBe(false);

      ws.close();
      await stopping;
      expect(events).toEqual(["close"]);
      expect(app.server).toBeUndefined();
    });

    it("closes what is left with 1001 at the deadline", async () => {
      const { app, events, url } = echoApp({ drainTimeoutMs: 100 });
      const ws = await open(`${url}/api/calls/feed`);
      const code = closed(ws);
      await app.stop();
      expect(await code).toBe(1001);
      expect(events).toEqual(["close"]);
    });

    it("drains in shutdown, before the app stops", async () => {
      const { app, events, url } = echoApp({ drainTimeoutMs: 100 });
      const ws = await open(`${url}/api/calls/feed`);
      const code = closed(ws);
      await app.shutdown();
      expect(await code).toBe(1001);
      expect(events).toEqual(["close"]);
    });

    it("skips the wait for stop(true) and shutdown(true)", async () => {
      for (const stop of ["stop", "shutdown"] as const) {
        const { app, url } = echoApp({ drainTimeoutMs: 60_000 });
        await open(`${url}/api/calls/feed`);
        const started = Date.now();
        await app[stop](true);
        expect(Date.now() - started).toBeLessThan(2000);
        expect(app.rawSockets().draining).toBe(false);
      }
    });

    it("shares one drain, and resolves at once without raw sockets", async () => {
      const { app } = echoApp();
      expect(app.drain()).toBe(app.drain(5));
      await app.drain();
      expect(app.rawSockets().draining).toBe(true);
      await app.stop();
      const plain = Brick.App({
        services: [Brick.Service("plain")],
        docs: false,
        requestLogging: false,
      });
      await plain.drain();
      expect(plain.rawSockets()).toEqual({
        draining: true,
        live: 0,
        routes: [],
      });
    });

    it("does not let an upgrade that was waiting slip in after the drain began", async () => {
      const service = Brick.Service("calls");
      service.rawSocket({
        name: "feed",
        guard: () => Effect.promise(() => Bun.sleep(150)),
        message: () => Effect.void,
      });
      const { app, url } = start(service);
      const upgrading = upgrade(`${url}/api/calls/feed`);
      await Bun.sleep(30);
      const started = Date.now();
      await app.drain(5000);
      // Drain waited for the pending upgrade, which was then refused.
      expect(Date.now() - started).toBeGreaterThanOrEqual(80);
      expect((await upgrading).status).toBe(503);
    });
  });

  it("runs a plugin's raw socket with the services of the app's layer", async () => {
    class Mailer extends Context.Service<Mailer, { from: string }>()(
      "test/raw-socket/Mailer",
    ) {}
    const seen: string[] = [];
    const live = Brick.Plugin({
      name: "@acme/live",
      service: ({ service }) => {
        service.rawSocket({
          name: "feed",
          message: function* () {
            seen.push((yield* Mailer).from);
          },
        });
      },
    });
    const service = Brick.Service("calls");
    service.use(live());
    const { url } = start(service, {
      layer: Layer.succeed(Mailer, { from: "app" }),
    });
    const ws = await open(`${url}/api/calls/feed`);
    ws.send("hi");
    await waitFor(() => seen.length === 1);
    expect(seen).toEqual(["app"]);
  });

  describe("visibility", () => {
    it("keeps raw routes out of definitions, /_brick, OpenAPI and the client contract", async () => {
      const service = Brick.Service("calls");
      service.rawSocket({ name: "secretFeed", message: () => Effect.void });
      service.socket({
        name: "live",
        input: { say: Schema.String },
        output: {},
        handlers: { say: () => Effect.void },
      });
      const app = Brick.App({ services: [service], requestLogging: false });
      expect(app.definition.sockets.map(({ name }) => name)).toEqual(["live"]);
      for (const path of ["/_brick/services", "/openapi.json"]) {
        const text = await (
          await app.handle(new Request(`http://localhost${path}`))
        ).text();
        expect(text).not.toContain("secretFeed");
        expect(text).not.toContain("secret-feed");
      }
      expect(JSON.stringify(app.clientContract())).not.toContain("secret");
      expect(app.rawSockets().routes.map(({ path }) => path)).toEqual([
        "/api/calls/secret-feed",
      ]);
      await app.stop();
    });

    it("refuses names and routes that clash", async () => {
      const service = Brick.Service("calls");
      service.rawSocket({ name: "feed", message: () => Effect.void });
      expect(() =>
        service.socket({
          name: "feed",
          input: {},
          output: {},
          handlers: {},
        }),
      ).toThrow("duplicate");
      expect(() =>
        service.rawSocket({ name: "feed", message: () => Effect.void }),
      ).toThrow("duplicate");
      expect(() =>
        Brick.App({
          services: [service],
          requestLogging: false,
          endpoints: [
            {
              method: "GET",
              path: "/api/calls/feed",
              handler: () => Effect.succeed("x"),
            },
          ],
        }),
      ).toThrow("conflicts with a socket");
      const late = Brick.App({ services: [service], requestLogging: false });
      expect(() =>
        late.endpoint({
          method: "GET",
          path: "/api/calls/feed",
          handler: () => Effect.succeed("x"),
        }),
      ).toThrow("conflicts with a socket");
      await late.stop();
    });

    it("checks the config", () => {
      const service = Brick.Service("calls");
      expect(() =>
        service.rawSocket({
          name: "a",
          schema: Schema.String,
          parse: String,
          message: () => Effect.void,
        } as never),
      ).toThrow("schema or a parse");
      expect(() =>
        service.rawSocket({
          name: "b",
          maxConnections: 0,
          message: () => Effect.void,
        }),
      ).toThrow("maxConnections");
    });
  });
});

describe("raw socket telemetry", () => {
  const CAPTURE = Symbol.for(Brick.GLOBAL_SYMBOL.logsCapture);
  const RECORD = Symbol.for(Brick.GLOBAL_SYMBOL.logsRecord);
  const links: { traceId: string }[][] = [];

  beforeEach(() => {
    Brick.spanStore.clear();
    links.length = 0;
    (globalThis as Record<symbol, unknown>)[CAPTURE] = true;
  });
  afterEach(() => {
    (globalThis as Record<symbol, unknown>)[CAPTURE] = undefined;
  });

  function traced() {
    const service = Brick.Service("calls");
    service.rawSocket({
      name: "feed",
      message: ({ data, socket }) =>
        Effect.gen(function* () {
          // What the CLI's console capture calls for `console.log`.
          (
            globalThis as Record<
              symbol,
              (level: string, args: unknown[]) => void
            >
          )[RECORD]!("info", ["made in message", data]);
          yield* Effect.log("logged in message");
          if (data === "link") {
            yield* socket.link(`00-${"c".repeat(32)}-${"d".repeat(16)}-01`);
            const span = yield* Effect.currentSpan;
            links.push(
              span.links.map((link) => ({ traceId: link.span.traceId })),
            );
          }
        }),
    });
    return start(service, { telemetry: true });
  }

  const finished = () =>
    Brick.spanStore.spans().find((item) => item.name === "socket calls.feed");

  it("records a span for the connection, with the frames and the console lines of its callbacks", async () => {
    const { url } = traced();
    const ws = await open(`${url}/api/calls/feed`);
    ws.send("hello");
    ws.send(new Uint8Array(4));
    await waitFor(() => ws.bufferedAmount === 0);
    await Bun.sleep(50);
    ws.close(1000);
    await waitFor(() => finished() !== undefined);
    const span = finished()!;
    expect(span.kind).toBe("server");
    expect(span.attributes).toMatchObject({
      "http.request.method": "GET",
      "http.route": "/api/calls/feed",
      "url.path": "/api/calls/feed",
      "http.response.status_code": 101,
      "brick.service": "calls",
      "brick.socket.name": "feed",
      "brick.socket.messages": 2,
      "brick.socket.bytes": 9,
      "brick.socket.close_code": 1000,
    });
    expect(typeof span.attributes["brick.socket.id"]).toBe("string");
    const logs = span.events
      .filter((event) => event.name === "log")
      .map((event) => event.attributes["log.message"]);
    expect(logs).toContain("made in message hello");
    expect(logs).toContain("logged in message");
    expect(span.status).toBe("unset");
  });

  it("continues the caller's trace from traceparent, and links one from a frame", async () => {
    const { url } = traced();
    const traceId = "a".repeat(32);
    const parentId = "b".repeat(16);
    const ws = await open(`${url}/api/calls/feed`, {
      traceparent: `00-${traceId}-${parentId}-01`,
    });
    ws.send("link");
    await waitFor(() => links.length === 1);
    ws.close(1000);
    await waitFor(() => finished() !== undefined);
    const span = finished()!;
    expect(span.traceId).toBe(traceId);
    expect(span.parentSpanId).toBe(parentId);
    expect(links[0]).toEqual([{ traceId: "c".repeat(32) }]);
  });

  it("marks the span as an error when a callback fails", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const service = Brick.Service("calls");
      service.rawSocket({
        name: "feed",
        message: () => Effect.die(new Error("boom")),
      });
      const { url } = start(service, { telemetry: true });
      const ws = await open(`${url}/api/calls/feed`);
      const code = closed(ws);
      ws.send("x");
      expect(await code).toBe(1011);
      await waitFor(() => finished() !== undefined);
      expect(finished()!.status).toBe("error");
    } finally {
      error.mockRestore();
    }
  });

  it("ends the span of a refused upgrade with its status", async () => {
    const service = Brick.Service("calls");
    service.rawSocket({
      name: "feed",
      guard: () => Effect.fail(new Brick.Forbidden({ message: "Refused" })),
      message: () => Effect.void,
    });
    const { url } = start(service, { telemetry: true });
    expect((await upgrade(`${url}/api/calls/feed`)).status).toBe(403);
    await waitFor(() => finished() !== undefined);
    expect(finished()!.attributes["http.response.status_code"]).toBe(403);
  });

  describe("access", () => {
    class SessionExpired extends Schema.TaggedError<SessionExpired>()(
      "SessionExpired",
      { message: Schema.String },
      { httpApiStatus: 401 },
    ) {}

    it("answers 500 to a guard that succeeds with a verdict, never opening the socket", async () => {
      const error = spyOn(console, "error").mockImplementation(() => {});
      try {
        for (const verdict of [false, true, null, 0, ""]) {
          const service = Brick.Service("calls");
          service.rawSocket({
            name: "feed",
            guard: (() => Effect.succeed(verdict)) as never,
            message: () => Effect.void,
          });
          const { url, app } = start(service);
          expect((await upgrade(`${url}/api/calls/feed`)).status).toBe(500);
          await app.stop(true);
          Brick.resetGlobalRegistry();
        }
      } finally {
        error.mockRestore();
      }
    });

    it("answers 403 to a refusal the middleware declared with a 401", async () => {
      const Session = Brick.Middleware({
        provides: Actor,
        error: SessionExpired,
        resolve: () => Effect.fail(new SessionExpired({ message: "Expired" })),
      });
      const service = Brick.Service("calls", { middleware: [Session] });
      service.rawSocket({ name: "feed", message: () => Effect.void });
      const { url } = start(service);
      expect((await upgrade(`${url}/api/calls/feed`)).status).toBe(403);
    });

    it("opens a public raw socket without the middleware, so preAuth can authenticate in-band", async () => {
      const Never = Brick.Middleware({
        provides: Actor,
        error: Brick.Unauthorized,
        resolve: () =>
          Effect.fail(new Brick.Unauthorized({ message: "Sign in" })),
      });
      const service = Brick.Service("calls", { middleware: [Never] });
      service.rawSocket({
        name: "feed",
        public: true,
        preAuth: {
          timeoutMs: 1000,
          message: ({ socket }) => Effect.sync(() => socket.authenticate()),
        },
        message: () => Effect.void,
      });
      service.rawSocket({ name: "closed", message: () => Effect.void });
      const { url } = start(service);
      await open(`${url}/api/calls/feed`);
      expect((await upgrade(`${url}/api/calls/closed`)).status).toBe(403);
    });
  });
});
