import { beforeEach, describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import { Context, Effect, Layer, Schema } from "effect";
import {
  brick,
  defineAction,
  defineService,
  defineStorage,
  defineTool,
  Forbidden,
  hmacSignature,
  memory,
  defineMiddleware,
  NotFound,
  spanStore,
  Unauthorized,
  type AnyService,
} from "../src";
import { get, postJson, track } from "./helpers";
import { closed, openSocket, run, start } from "./socket-helpers";

class Mailer extends Context.Service<Mailer, { sent: string[] }>()(
  "test/HandlersMailer",
) {}

class Actor extends Context.Service<Actor, { name: string }>()(
  "test/HandlersActor",
) {}
class Origin extends Context.Service<Origin, { name: string }>()(
  "shop/Origin",
) {}

// Both middleware are generators: each records a span named after what it provides.
const FromOrigin = defineMiddleware({
  provides: Origin,
  resolve: function* ({ request }) {
    yield* Effect.void;
    return { name: request.headers.get("x-origin") ?? "web" };
  },
});
const Authenticated = defineMiddleware({
  provides: Actor,
  error: Unauthorized,
  resolve: function* ({ request }) {
    yield* Effect.void;
    const name = request.headers.get("x-user");
    if (!name) return yield* new Unauthorized({ message: "Sign in" });
    return { name };
  },
  identity: (actor) => ({ id: actor.name }),
});

const mailer = { sent: [] as string[] };
const layer = Layer.succeed(Mailer)(mailer);

beforeEach(() => {
  mailer.sent.length = 0;
  spanStore.clear();
});

const Greeting = Schema.Struct({ greeting: Schema.String });

/** An app over `service`, with telemetry on and the mailer in its layer. */
const serve = (service: AnyService) =>
  track(
    brick({
      services: [service],
      layer,
      telemetry: true,
      requestLogging: false,
    }),
  );

const spanNamed = (name: string) => {
  const span = spanStore.spans().find((item) => item.name === name);
  if (!span) throw new Error(`No finished span named ${name}`);
  return span;
};

describe("actions", () => {
  // The generator form and the Effect form of one action answer alike.
  function shop() {
    const service = defineService("shop", {
      middleware: [FromOrigin, Authenticated],
    });
    service.action({
      name: "greet",
      input: Schema.Struct({ name: Schema.String }),
      output: Greeting,
      guard: function* () {
        const actor = yield* Actor;
        if (actor.name === "mallory")
          return yield* new Forbidden({ message: "no mallory" });
      },
      execute: function* ({ input }) {
        const outbox = yield* Mailer;
        const origin = yield* Origin;
        const actor = yield* Actor;
        if (input.name === "nobody")
          return yield* new NotFound({ message: "no one" });
        outbox.sent.push(`${origin.name}:${input.name}`);
        return { greeting: `hello ${input.name} from ${actor.name}` };
      },
    });
    service.action({
      name: "greetEffect",
      input: Schema.Struct({ name: Schema.String }),
      output: Greeting,
      guard: () =>
        Actor.use((actor) =>
          actor.name === "mallory"
            ? Effect.fail(new Forbidden({ message: "no mallory" }))
            : Effect.void,
        ),
      execute: ({ input }) =>
        Effect.gen(function* () {
          const outbox = yield* Mailer;
          const origin = yield* Origin;
          const actor = yield* Actor;
          if (input.name === "nobody")
            return yield* new NotFound({ message: "no one" });
          outbox.sent.push(`${origin.name}:${input.name}`);
          return { greeting: `hello ${input.name} from ${actor.name}` };
        }),
    });
    return service;
  }

  it("runs a generator execute, guard and middleware as the Effect form does", async () => {
    const app = serve(shop());
    const headers = { "x-user": "ada", "x-origin": "mobile" };
    for (const name of ["greet", "greet-effect"]) {
      const response = await postJson(
        app,
        `/api/shop/${name}`,
        { name: "bob" },
        headers,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ greeting: "hello bob from ada" });
    }
    expect(mailer.sent).toEqual(["mobile:bob", "mobile:bob"]);
  });

  it("answers a refused middleware, a refused guard and a declared error from a generator as the Effect form does", async () => {
    const app = serve(shop());
    for (const name of ["greet", "greet-effect"]) {
      const anonymous = await postJson(app, `/api/shop/${name}`, {
        name: "bob",
      });
      const refused = await postJson(
        app,
        `/api/shop/${name}`,
        { name: "bob" },
        { "x-user": "mallory" },
      );
      const missing = await postJson(
        app,
        `/api/shop/${name}`,
        { name: "nobody" },
        { "x-user": "ada" },
      );
      expect([anonymous.status, refused.status, missing.status]).toEqual([
        401, 403, 404,
      ]);
      expect((await refused.json()).message).toBe("no mallory");
      expect((await missing.json()).code).toBe("NOT_FOUND");
    }
  });

  it("records one span per generator callback, named after the action", async () => {
    const app = serve(shop());
    await postJson(
      app,
      "/api/shop/greet",
      { name: "bob" },
      { "x-user": "ada" },
    );
    const action = spanNamed("action shop.greet");
    expect(spanNamed("shop.greet").parentSpanId).toBe(action.spanId);
    expect(spanNamed("shop.greet.guard").parentSpanId).toBe(action.spanId);
    expect(spanNamed("shop/Origin.resolve").traceId).toBe(action.traceId);
    expect(spanNamed("test/HandlersActor.resolve").traceId).toBe(
      action.traceId,
    );
  });

  it("records no span of its own for an Effect callback", async () => {
    const app = serve(shop());
    await postJson(
      app,
      "/api/shop/greet-effect",
      { name: "bob" },
      { "x-user": "ada" },
    );
    const names = spanStore.spans().map((span) => span.name);
    expect(names).toContain("action shop.greetEffect");
    expect(names).not.toContain("shop.greetEffect");
    expect(names).not.toContain("shop.greetEffect.guard");
  });

  it("runs a generator action in-process with run", async () => {
    const service = defineService("calc");
    const double = service.action({
      name: "double",
      input: Schema.Struct({ n: Schema.Number }),
      execute: function* ({ input }) {
        const outbox = yield* Mailer;
        outbox.sent.push(String(input.n));
        return input.n * 2;
      },
    });
    const result = await Effect.runPromise(
      double.run({ n: 2 }).pipe(Effect.provide(layer)),
    );
    expect(result).toBe(4);
    expect(mailer.sent).toEqual(["2"]);
  });

  it("takes a generator in an action and a tool defined outside a service", async () => {
    const standalone = defineAction({
      name: "add",
      input: Schema.Struct({ a: Schema.Number, b: Schema.Number }),
      execute: function* ({ input }) {
        yield* Effect.void;
        return input.a + input.b;
      },
    });
    const tool = defineTool({
      name: "echo",
      input: Schema.Struct({ message: Schema.String }),
      output: Schema.String,
      execute: function* ({ input }) {
        yield* Effect.void;
        return `Echo: ${input.message}`;
      },
    });
    expect(await Effect.runPromise(standalone.run({ a: 1, b: 2 }))).toBe(3);
    expect(await Effect.runPromise(tool.run({ message: "hi" }))).toBe(
      "Echo: hi",
    );
    const service = defineService("tools");
    service.action(standalone);
    service.tool(tool);
    const app = serve(service);
    const response = await postJson(app, "/api/tools/add", { a: 2, b: 3 });
    expect(await response.json()).toBe(5);
    expect(spanNamed("tools.add").parentSpanId).toBe(
      spanNamed("action tools.add").spanId,
    );
  });
});

describe("strict", () => {
  function strictness() {
    const service = defineService("strictness");
    const input = Schema.Struct({
      a: Schema.String,
      nested: Schema.optional(Schema.Struct({ b: Schema.String })),
    });
    const ok = () => Effect.succeed("ok");
    service.action({ name: "byDefault", input, execute: ok });
    service.action({ name: "off", strict: false, input, execute: ok });
    service.action({ name: "root", strict: true, input, execute: ok });
    service.action({ name: "deep", strict: "deep", input, execute: ok });
    return track(brick({ services: [service], requestLogging: false }));
  }
  const extra = { a: "x", other: 1 };
  const extraNested = { a: "x", nested: { b: "y", other: 1 } };

  it("rejects an unknown key of the input unless the action opts out", async () => {
    const app = strictness();
    const refused = await postJson(app, "/api/strictness/by-default", extra);
    expect(refused.status).toBe(400);
    expect((await refused.json()).errors).toEqual([
      { path: "/other", message: "Unexpected property" },
    ]);
    expect(
      (await postJson(app, "/api/strictness/by-default", { a: "x" })).status,
    ).toBe(200);
    expect((await postJson(app, "/api/strictness/off", extra)).status).toBe(
      200,
    );
  });

  it("checks the root object by default, and every object with deep", async () => {
    const app = strictness();
    const nested = (name: string) =>
      postJson(app, `/api/strictness/${name}`, extraNested).then(
        (response) => response.status,
      );
    expect(await nested("by-default")).toBe(200);
    expect(await nested("root")).toBe(200);
    expect(await nested("off")).toBe(200);
    expect(await nested("deep")).toBe(400);
  });

  it("rejects an unknown query key of a GET action", async () => {
    const service = defineService("lookup");
    service.action({
      name: "find",
      method: "GET",
      input: Schema.Struct({ id: Schema.String }),
      execute: ({ input }) => Effect.succeed(input.id),
    });
    const app = track(brick({ services: [service], requestLogging: false }));
    expect((await get(app, "/api/lookup/find?id=1")).status).toBe(200);
    expect((await get(app, "/api/lookup/find?id=1&utm=x")).status).toBe(400);
  });
});

describe("webhooks", () => {
  const SECRET = "whsec-handlers";
  const body = JSON.stringify({ action: "a" });
  const signature = `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
  const hmac = hmacSignature({
    secret: SECRET,
    header: "x-hub-signature-256",
    prefix: "sha256=",
  });

  function hooks(generator: boolean) {
    const service = defineService("hooks");
    const seen: string[] = [];
    service.webhook({
      name: "github",
      input: Schema.Struct({ action: Schema.String }),
      verify: generator
        ? function* (request) {
            return yield* hmac(request);
          }
        : hmac,
      eventId: generator
        ? function* ({ headers }) {
            yield* Effect.void;
            return headers.get("x-delivery") ?? undefined;
          }
        : ({ headers }) =>
            Effect.succeed(headers.get("x-delivery") ?? undefined),
      execute: generator
        ? function* ({ input, eventId }) {
            const outbox = yield* Mailer;
            outbox.sent.push(`${eventId}:${input.action}`);
            seen.push(input.action);
            return { ok: true };
          }
        : ({ input, eventId }) =>
            Effect.gen(function* () {
              const outbox = yield* Mailer;
              outbox.sent.push(`${eventId}:${input.action}`);
              seen.push(input.action);
              return { ok: true };
            }),
    });
    const app = track(
      brick({
        services: [service],
        layer,
        storage: defineStorage({ driver: memory() }),
        requestLogging: false,
        telemetry: true,
      }),
    );
    const post = (id: string, payload = body, sign = signature) =>
      app.handle(
        new Request("http://localhost/api/hooks/github", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": sign,
            "x-delivery": id,
          },
          body: payload,
        }),
      );
    return { post, seen };
  }

  for (const generator of [true, false])
    it(`runs the ${generator ? "generator" : "Effect"} form of verify, eventId and execute`, async () => {
      const { post, seen } = hooks(generator);
      const first = await post("d1");
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({ ok: true });
      // The same delivery again is a repeat; a bad signature is refused.
      expect(await (await post("d1")).json()).toEqual({ duplicate: true });
      expect((await post("d2", body, "sha256=00")).status).toBe(401);
      expect(seen).toEqual(["a"]);
      expect(mailer.sent).toEqual(["d1:a"]);
    });

  it("names the spans of a generator webhook after it", async () => {
    const { post } = hooks(true);
    await post("d3");
    for (const name of [
      "hooks.github",
      "hooks.github.verify",
      "hooks.github.eventId",
    ])
      expect(spanNamed(name).name).toBe(name);
  });

  it("drops a provider's undeclared fields instead of refusing the delivery", async () => {
    const { post, seen } = hooks(true);
    const payload = JSON.stringify({ action: "a", sender: { login: "x" } });
    const sign = `sha256=${createHmac("sha256", SECRET).update(payload).digest("hex")}`;
    expect((await post("d4", payload, sign)).status).toBe(200);
    expect(seen).toEqual(["a"]);
  });
});

describe("sockets", () => {
  function chat(generator: boolean) {
    const service = defineService("chat", { middleware: [Authenticated] });
    const events: string[] = [];
    const log = (event: string) => Effect.sync(() => void events.push(event));
    const live = service.socket({
      name: "live",
      input: { say: Schema.String },
      output: { message: Schema.String },
      allowMissingOrigin: true,
      ...(generator
        ? {
            guard: function* () {
              const actor = yield* Actor;
              if (actor.name === "mallory")
                return yield* new Forbidden({ message: "no mallory" });
            },
            rooms: function* () {
              const actor = yield* Actor;
              return [`user:${actor.name}`];
            },
            join: function* ({ room }) {
              yield* Effect.void;
              return room.startsWith("doc:");
            },
            open: function* ({ socket }) {
              yield* log("open");
              yield* socket.send("message", "welcome");
            },
            close: function* () {
              yield* log("close");
            },
            handlers: {
              say: function* ({ input, socket }) {
                yield* socket.send("message", `echo ${input}`);
              },
            },
          }
        : {
            guard: () =>
              Actor.use((actor) =>
                actor.name === "mallory"
                  ? Effect.fail(new Forbidden({ message: "no mallory" }))
                  : Effect.void,
              ),
            rooms: () =>
              Actor.use((actor) => Effect.succeed([`user:${actor.name}`])),
            join: ({ room }) => Effect.succeed(room.startsWith("doc:")),
            open: ({ socket }) =>
              log("open").pipe(
                Effect.andThen(socket.send("message", "welcome")),
              ),
            close: () => log("close"),
            handlers: {
              say: ({ input, socket }) =>
                socket.send("message", `echo ${input}`),
            },
          }),
    });
    return { live, events, url: start({ services: [service] }) };
  }

  for (const generator of [true, false])
    it(`runs the ${generator ? "generator" : "Effect"} form of every socket callback`, async () => {
      const { live, events, url } = chat(generator);
      // The middleware refuses an anonymous upgrade, and the guard a refused user's.
      const upgrade = async (user?: string) =>
        (
          await fetch(`${url}/v2/chat/live`, {
            headers: {
              upgrade: "websocket",
              connection: "Upgrade",
              "sec-websocket-version": "13",
              "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
              ...(user && { "x-user": user }),
            },
          })
        ).status;
      expect([await upgrade(), await upgrade("mallory")]).toEqual([403, 403]);
      const ws = await openSocket(`${url}/v2/chat/live`, { "x-user": "ada" });
      const received: string[] = [];
      ws.addEventListener("message", ({ data }) => {
        const frame = JSON.parse(String(data));
        if (frame.event === "message") received.push(frame.data);
      });
      ws.send(JSON.stringify({ event: "say", data: "hi" }));
      await Bun.sleep(50);
      await run(live.emit("user:ada", "message", "to the user room"));
      ws.send(JSON.stringify({ event: "$join", data: { room: "doc:1" } }));
      await Bun.sleep(50);
      await run(live.emit("doc:1", "message", "to the doc room"));
      await Bun.sleep(50);
      const ended = closed(ws);
      ws.close();
      await ended;
      await Bun.sleep(50);
      expect(received).toEqual([
        "welcome",
        "echo hi",
        "to the user room",
        "to the doc room",
      ]);
      expect(events).toEqual(["open", "close"]);
    });
});
