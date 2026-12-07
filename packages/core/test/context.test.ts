import { expect, it, spyOn } from "bun:test";
import { Context, Effect, Layer, Schema } from "effect";
import {
  Forbidden,
  GLOBAL_SYMBOL,
  Unauthorized,
  brick,
  defineService,
  defineMiddleware,
  spanStore,
} from "../src";
import { get, postJson, track } from "./helpers";

interface User {
  id: string;
  email: string;
  role: "admin" | "member";
}

const sessions: Record<string, User> = {
  "Bearer valid-token": {
    id: "usr_alice",
    email: "alice@example.com",
    role: "admin",
  },
  "Bearer member-token": {
    id: "usr_bob",
    email: "bob@example.com",
    role: "member",
  },
};
const asUser = (token?: string) =>
  new Request("http://localhost", {
    headers: token ? { authorization: token } : {},
  });

class Actor extends Context.Service<Actor, User>()("test/ContextActor") {}
class Tenant extends Context.Service<Tenant, { id: string }>()(
  "test/ContextTenant",
) {}

let actors = 0;
let tenants = 0;
const Authenticated = defineMiddleware({
  provides: Actor,
  error: Unauthorized,
  resolve: ({ request }) => {
    actors++;
    const user = sessions[request.headers.get("authorization") ?? ""];
    return user
      ? Effect.succeed(user)
      : Effect.fail(new Unauthorized({ message: "Sign in" }));
  },
});
// A second middleware reads what the first provided, as `context` once read what `identity` returned.
const TenantOfActor = defineMiddleware({
  provides: Tenant,
  resolve: function* () {
    tenants++;
    const actor = yield* Actor;
    return { id: actor.email.split("@")[1]! };
  },
});

/** Runs an in-process call: its type asks for what the middleware provides, which it resolves from `ctx.request` or finds already provided. */
const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
  Effect.runPromise(effect as Effect.Effect<A, E>);

it("resolves the actor of an in-process call from ctx.request, and a guard refuses by failing", async () => {
  const docs = defineService("docs", { middleware: [Authenticated] });
  const create = docs.action({
    name: "createDoc",
    input: Schema.Struct({ title: Schema.String }),
    output: Schema.Struct({ id: Schema.String, authorEmail: Schema.String }),
    guard: function* () {
      const actor = yield* Actor;
      if (actor.role !== "admin")
        return yield* new Forbidden({ message: "Admins only" });
    },
    execute: function* ({ input }) {
      const author = yield* Actor;
      return { id: `doc_${input.title}`, authorEmail: author.email };
    },
  });
  const flip = <A, E>(effect: Effect.Effect<A, E, any>) =>
    run(Effect.flip(effect));
  expect(await flip(create.run({ title: "x" }))).toMatchObject({
    _tag: "Unauthorized",
    message: "Sign in",
  });
  expect(
    await run(
      create.run({ title: "x" }, { request: asUser("Bearer valid-token") }),
    ),
  ).toEqual({ id: "doc_x", authorEmail: "alice@example.com" });
  expect(
    await flip(
      create.run({ title: "x" }, { request: asUser("Bearer member-token") }),
    ),
  ).toMatchObject({ _tag: "Forbidden", message: "Admins only" });
});

const secured = defineService("secured", {
  middleware: [Authenticated, TenantOfActor],
});
const who = secured.action({
  name: "who",
  // The guard and the handler read the same values: nothing resolves twice.
  guard: function* () {
    yield* Actor;
    yield* Tenant;
  },
  execute: function* () {
    const actor = yield* Actor;
    const tenant = yield* Tenant;
    return { id: actor.id, tenant: tenant.id };
  },
});
const ping = secured.action({
  name: "ping",
  public: true,
  execute: () => Effect.succeed("pong"),
});

it("runs each middleware once per call, and the second sees the first's actor", async () => {
  actors = tenants = 0;
  expect(
    await run(who.run(undefined, { request: asUser("Bearer valid-token") })),
  ).toEqual({ id: "usr_alice", tenant: "example.com" });
  expect([actors, tenants]).toEqual([1, 1]);
  // The first refuses: the second never runs.
  expect(await run(Effect.flip(who.run()))).toBeInstanceOf(Unauthorized);
  expect([actors, tenants]).toEqual([2, 1]);
});

it("keeps an actor the caller provided, resolving only what is missing, and runs a public action with none", async () => {
  actors = tenants = 0;
  const alice = sessions["Bearer valid-token"]!;
  expect(
    await run(who.run().pipe(Effect.provideService(Actor, alice))),
  ).toEqual({ id: "usr_alice", tenant: "example.com" });
  // The actor was not resolved from the request, but the tenant derived from it.
  expect([actors, tenants]).toEqual([0, 1]);
  expect(await run(ping.run())).toBe("pong");
  expect([actors, tenants]).toEqual([0, 1]);
});

it("carries the request and ids, and echoes the trace ids over HTTP", async () => {
  const service = defineService("ids");
  service.action({
    name: "show",
    method: "GET",
    execute: ({ ctx }) =>
      Effect.succeed({
        traceId: ctx.traceId,
        requestId: ctx.requestId,
        path: new URL(ctx.request.url).pathname,
      }),
  });
  const app = track(brick({ services: [service], requestLogging: false }));
  const response = await get(app, "/api/ids/show", {
    "x-trace-id": "tr_1",
    "x-request-id": "req_1",
  });
  expect(response.headers.get("x-trace-id")).toBe("tr_1");
  expect(response.headers.get("x-request-id")).toBe("req_1");
  expect(await response.json()).toEqual({
    traceId: "tr_1",
    requestId: "req_1",
    path: "/api/ids/show",
  });
  const fresh = await get(app, "/api/ids/show");
  expect(fresh.headers.get("x-trace-id")).toMatch(/^tr_/);
  expect(fresh.headers.get("x-request-id")).toMatch(/^req_/);
});

class Mailer extends Context.Service<
  Mailer,
  { send: (to: string) => Effect.Effect<string> }
>()("test/Mailer") {
  static readonly layer = Layer.succeed(Mailer)({
    send: (to) => Effect.succeed(`sent:${to}`),
  });
}
class Sender extends Context.Service<Sender, { from: string }>()(
  "test/Sender",
) {}

it("gives callbacks, and the middleware, the services of the app layer", async () => {
  // The middleware needs the app's Mailer to resolve; the action needs it too.
  const FromMailer = defineMiddleware({
    provides: Sender,
    resolve: () =>
      Mailer.use((mailer) => mailer.send("sender")).pipe(
        Effect.map((from) => ({ from })),
      ),
  });
  const service = defineService("mail", { middleware: [FromMailer] });
  const send = service.action({
    name: "send",
    input: Schema.Struct({ to: Schema.String }),
    execute: function* ({ input }) {
      const sender = yield* Sender;
      const mailer = yield* Mailer;
      return `${sender.from}>${yield* mailer.send(input.to)}`;
    },
  });
  const app = track(
    brick({ services: [service], layer: Mailer.layer, requestLogging: false }),
  );
  const response = await postJson(app, "/api/mail/send", { to: "a@b.c" });
  expect(await response.text()).toBe("sent:sender>sent:a@b.c");
  // In-process, the caller provides the app layer; the middleware resolves from the request.
  expect(
    await run(send.run({ to: "x" }).pipe(Effect.provide(Mailer.layer))),
  ).toBe("sent:sender>sent:x");
});

it("answers 500 without leaking when a required service is missing", async () => {
  const service = defineService("missing");
  service.action({
    name: "go",
    execute: () => Mailer.use((mailer) => mailer.send("x")),
  });
  const log = (await import("bun:test"))
    .spyOn(console, "error")
    .mockImplementation(() => {});
  try {
    const response = await postJson(
      track(brick({ services: [service], requestLogging: false })),
      "/api/missing/go",
    );
    expect(response.status).toBe(500);
    expect((await response.json()).message).toBe("Internal Server Error");
  } finally {
    log.mockRestore();
  }
});

it("carries Effect.log from an action to the captured logs, and prints it with the call's ids", async () => {
  const key = Symbol.for(GLOBAL_SYMBOL.logsCapture);
  const service = defineService("chatter");
  service.action({
    name: "talk",
    execute: () => Effect.log("hello from the action"),
  });
  const app = track(
    brick({ services: [service], requestLogging: false, telemetry: true }),
  );
  const headers = { "x-request-id": "req_log", "x-trace-id": "tr_log" };
  (globalThis as Record<symbol, unknown>)[key] = true;
  try {
    await postJson(app, "/api/chatter/talk", {}, headers);
  } finally {
    delete (globalThis as Record<symbol, unknown>)[key];
  }
  const span = spanStore
    .spans()
    .find((item) => item.name === "action chatter.talk");
  const messages = span?.events
    .filter((event) => event.name === "log")
    .map((event) => String(event.attributes?.["log.message"]));
  expect(messages).toEqual(["hello from the action"]);

  // Not captured: printed to the console, with the ids after the message.
  const printed: unknown[][] = [];
  const spy = spyOn(console, "log").mockImplementation((...args) => {
    printed.push(args);
  });
  try {
    await postJson(app, "/api/chatter/talk", {}, headers);
  } finally {
    spy.mockRestore();
  }
  expect(printed).toContainEqual([
    "[INFO]",
    "hello from the action",
    { requestId: "req_log", traceId: "tr_log" },
  ]);
});
