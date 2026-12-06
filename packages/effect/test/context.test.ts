import { expect, it, spyOn } from "bun:test";
import { Context, Effect, Layer, Schema } from "effect";
import { brick, defineService, GLOBAL_SYMBOL, spanStore } from "../src";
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
};
const asUser = (token?: string) =>
  new Request("http://localhost", {
    headers: token ? { authorization: token } : {},
  });

it("narrows ctx.user to non-null where authorize is declared", async () => {
  const docs = defineService("docs", {
    identity: ({ request }) =>
      Effect.succeed(
        sessions[request.headers.get("authorization") ?? ""] ?? null,
      ),
  });
  const create = docs.action({
    name: "createDoc",
    input: Schema.Struct({ title: Schema.String }),
    output: Schema.Struct({ id: Schema.String, authorEmail: Schema.String }),
    authorize: ({ ctx }) => Effect.succeed(ctx.user !== null),
    execute: ({ input, ctx }) => {
      const author: User = ctx.user;
      return Effect.succeed({
        id: `doc_${input.title}`,
        authorEmail: author.email,
      });
    },
  });
  const failure = await Effect.runPromise(
    Effect.flip(create.run({ title: "x" })),
  );
  expect(failure).toMatchObject({
    code: "UNAUTHORIZED",
    status: 401,
    message: "Access denied for action 'createDoc'",
  });
  expect(
    await Effect.runPromise(
      create.run({ title: "x" }, { request: asUser("Bearer valid-token") }),
    ),
  ).toEqual({ id: "doc_x", authorEmail: "alice@example.com" });
  const forbidden = defineService("forbidden", {
    identity: () => Effect.succeed({ id: "u" }),
  });
  const denied = forbidden.action({
    name: "no",
    authorize: () => Effect.succeed(false),
    execute: () => Effect.void,
  });
  expect(await Effect.runPromise(Effect.flip(denied.run()))).toMatchObject({
    code: "FORBIDDEN",
    status: 403,
  });
});

it("runs the context hook once per call, and identity sees what context added", async () => {
  let contexts = 0;
  let identities = 0;
  const service = defineService("secured", {
    context: ({ request }) => {
      contexts++;
      return Effect.succeed({ token: request.headers.get("authorization") });
    },
    identity: ({ token }) => {
      identities++;
      return Effect.succeed(token ? { id: token } : null);
    },
  });
  const who = service.action({
    name: "who",
    execute: ({ ctx }) => Effect.succeed({ user: ctx.user, token: ctx.token }),
  });
  expect(
    await Effect.runPromise(who.run(undefined, { request: asUser("t1") })),
  ).toEqual({
    user: { id: "t1" },
    token: "t1",
  });
  expect(await Effect.runPromise(who.run())).toEqual({
    user: null,
    token: null,
  });
  expect([contexts, identities]).toEqual([2, 2]);
});

it("takes ctx.user from context when there is no identity, and null otherwise", async () => {
  const withContext = defineService("with_context", {
    context: () => Effect.succeed({ user: { id: "from-context" }, extra: 1 }),
  });
  const a = withContext.action({
    name: "a",
    execute: ({ ctx }) => Effect.succeed([ctx.user.id, ctx.extra]),
  });
  expect(await Effect.runPromise(a.run())).toEqual(["from-context", 1]);
  const plain = defineService("plain");
  const b = plain.action({
    name: "b",
    execute: ({ ctx }) => Effect.succeed(ctx.user),
  });
  expect(await Effect.runPromise(b.run())).toBeNull();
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

it("gives callbacks the services of the app layer", async () => {
  const service = defineService("mail", {
    context: () => Mailer.use((mailer) => Effect.succeed({ mailer })),
  });
  const send = service.action({
    name: "send",
    input: Schema.Struct({ to: Schema.String }),
    execute: ({ input, ctx }) => ctx.mailer.send(input.to),
  });
  const app = track(
    brick({ services: [service], layer: Mailer.layer, requestLogging: false }),
  );
  const response = await postJson(app, "/api/mail/send", { to: "a@b.c" });
  expect(await response.text()).toBe("sent:a@b.c");
  expect(
    await Effect.runPromise(
      send.run({ to: "x" }).pipe(Effect.provide(Mailer.layer)),
    ),
  ).toBe("sent:x");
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
