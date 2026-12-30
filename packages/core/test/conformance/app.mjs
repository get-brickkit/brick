// The server of the conformance suite, which `bun` or any `node` runs as it is. The apps of `wire.test.ts`, `crud-wire`
// and `resource-wire` are written again here, and what they answer is held by the same frozen fixtures.
import { createInterface } from "node:readline";
import { eq } from "drizzle-orm";
import { pgTable, serial, text, integer } from "drizzle-orm/pg-core";
import { Context, Effect, Layer, Schema } from "effect";
import { HttpEffect, HttpServerResponse } from "effect/http";
import * as Brick from "../../dist/index.js";
import { createServer as brickServer } from "../../dist/node.js";
import { rawSocket, socket } from "../../../sockets/dist/index.js";
import { hmacSignature, webhook } from "../../../webhooks/dist/index.js";
import { listenOwn, who } from "./own-port.mjs";

const Down = class extends Schema.TaggedError()(
  "Down",
  { message: Schema.String },
  { httpApiStatus: 503 },
) {};
class Caller extends Context.Service()("test/Caller") {}
const SignedIn = Brick.Middleware({
  provides: Caller,
  error: Brick.Unauthorized,
  resolve: ({ request }) => {
    const id = request.headers.get("authorization");
    return id
      ? Effect.succeed({ id, role: request.headers.get("x-role") ?? "member" })
      : Effect.fail(new Brick.Unauthorized({ message: "Sign in" }));
  },
});
const ok = () => Effect.succeed("ok");
const APP = "https://app.example.com";
const app = (options) =>
  Brick.App({ requestLogging: false, drainTimeoutMs: 400, ...options });

const apps = {};

// `wire.test.ts`, "HTTP surface"
{
  const files = Brick.Service("files");
  files.action({
    name: "upload",
    input: Schema.Struct({
      file: Brick.UploadedFile({ maxSize: 16 }),
      copies: Schema.Number,
    }),
    output: Schema.Struct({ text: Schema.String }),
    execute: ({ input }) =>
      Effect.map(
        Effect.promise(() => input.file.text()),
        (read) => ({ text: `${input.file.name}:${read}x${input.copies}` }),
      ),
  });
  apps.http = app({
    title: "Wire API",
    cors: { origin: [APP], credentials: true },
    reference: true,
    openApiPath: "/spec.json",
    docsPath: "/api-docs",
    swaggerPath: "/ui",
    services: [files],
    endpoints: [
      {
        method: "GET",
        path: "/p/:slug",
        handler: ({ params, set }) =>
          Effect.sync(() => {
            set.headers["content-type"] = "text/html; charset=utf-8";
            set.status = params.slug === "hello" ? 200 : 404;
            return `<h1>${params.slug}</h1>`;
          }),
      },
    ],
  });
}

// "denied calls"
{
  const orders = Brick.Service("orders", { middleware: [SignedIn] });
  orders.action({
    name: "secret",
    execute: () => Effect.succeed("classified"),
  });
  orders.action({
    name: "admin",
    guard: function* () {
      const caller = yield* Caller;
      if (caller.role !== "admin")
        return yield* new Brick.Forbidden({
          message: "Access denied for action 'admin'",
        });
    },
    execute: () => Effect.succeed("done"),
  });
  apps.denied = app({ services: [orders] });
}

// "how a body is read", "a body that is not JSON", "a form body"
{
  const probe = Brick.Service("probe");
  probe.action({
    name: "go",
    strict: false,
    input: Schema.Struct({ a: Schema.String }),
    execute: ok,
  });
  probe.action({
    name: "opt",
    strict: false,
    input: Schema.Struct({ a: Schema.optional(Schema.String) }),
    execute: ok,
  });
  probe.action({ name: "noin", execute: ok });
  probe.action({ name: "any", input: Schema.Unknown, execute: ok });
  probe.action({
    name: "many",
    input: Schema.Struct({ a: Schema.Array(Schema.String) }),
    execute: (input) => Effect.succeed(input),
  });
  apps.probe = app({ services: [probe] });
  apps.probe.endpoint({ method: "POST", path: "/raw", handler: ok });
}

// "a body over its limit"
{
  const hooks = Brick.Service("hooks");
  webhook(hooks, {
    name: "signed",
    verify: hmacSignature({
      secret: "whsec-wire-secret",
      header: "x-signature",
    }),
    input: Schema.Struct({ action: Schema.String }),
    maxBodyBytes: 100,
    replay: false,
    execute: () => Effect.void,
  });
  apps.limit = app({ services: [hooks] });
  apps.limit.endpoint({
    method: "POST",
    path: "/raw",
    maxBodyBytes: 100,
    handler: ({ body }) => Effect.succeed({ got: JSON.stringify(body).length }),
  });
}

// "errors an action throws"
{
  const library = (status) =>
    Object.assign(new Error("library secret"), {
      status,
      code: "LIB_CODE",
      details: { secret: 1 },
    });
  const kinds = {
    "library-404": () => library(404),
    "library-500": () => library(500),
    plain: () => new Error("private"),
    string: () => "private",
    lookalike: () => ({
      code: "NOT_FOUND",
      message: "Looks like one",
      status: 404,
    }),
    "code-only": () => Object.assign(new Error("x"), { code: "NOT_FOUND" }),
  };
  const forms = {
    sync: (make) =>
      Effect.sync(() => {
        throw make();
      }),
    promise: (make) => Effect.promise(() => Promise.reject(make())),
    die: (make) => Effect.die(make()),
    fail: (make) => Effect.fail(make()),
  };
  const errs = Brick.Service("errs");
  for (const [kind, make] of Object.entries(kinds))
    for (const [form, run] of Object.entries(forms))
      errs.action({ name: `${kind}-${form}`, execute: () => run(make) });
  apps.errors = app({ services: [errs] });
}

// "raw sockets"
{
  class Token extends Context.Service()("test/Token") {}
  const calls = Brick.Service("calls", {
    middleware: [
      Brick.Middleware({
        provides: Token,
        resolve: ({ request }) =>
          Effect.succeed({ value: request.headers.get("x-token") ?? "" }),
      }),
    ],
  });
  rawSocket(calls, {
    name: "feed",
    maxConnections: 1,
    guard: function* () {
      const token = yield* Token;
      if (token.value !== "ok")
        return yield* new Brick.Forbidden({ message: "Bad token" });
    },
    message: ({ data, socket }) => Effect.asVoid(socket.send(`echo ${data}`)),
  });
  rawSocket(calls, {
    name: "typed",
    schema: Schema.Struct({ n: Schema.Number }),
    message: ({ data, socket }) => Effect.asVoid(socket.send(`n ${data.n}`)),
  });
  rawSocket(calls, {
    name: "small",
    maxPayloadBytes: 10,
    message: () => Effect.void,
  });
  rawSocket(calls, {
    name: "gated",
    preAuth: {
      timeoutMs: 150,
      message: ({ data, socket }) =>
        data === "ok" ? socket.authenticate() : socket.close(1008),
    },
    message: ({ data, socket }) => Effect.asVoid(socket.send(`in ${data}`)),
  });
  apps.raw = app({ services: [calls] });
}

// "socket handler failures"
{
  const chat = Brick.Service("chat");
  socket(chat, {
    name: "live",
    input: { say: Schema.String },
    output: { message: Schema.String },
    allowMissingOrigin: true,
    errors: [Down],
    handlers: { say: () => Effect.die(new Down({ message: "Down" })) },
  });
  apps.failure = app({ services: [chat], docs: false, prefix: "/v2" });
}

// What the server itself does: a typed socket with rooms and replay, and requests that no frozen answer holds.
{
  class User extends Context.Service()("test/User") {}
  const shop = Brick.Service("shop", {
    middleware: [
      Brick.Middleware({
        provides: User,
        error: Brick.Unauthorized,
        resolve: ({ request }) => {
          const id = request.headers.get("authorization")?.slice(7);
          if (request.headers.get("upgrade") && !id)
            return Effect.fail(new Brick.Unauthorized({ message: "Sign in" }));
          return Effect.succeed({ id: id ?? "nobody" });
        },
      }),
    ],
  });
  const live = socket(shop, {
    name: "live",
    input: { ping: Schema.Null, fill: Schema.Number, big: Schema.Number },
    output: {
      pong: Schema.String,
      ordered: Schema.String,
      fill: Schema.String,
    },
    replay: { keep: 10, maxAgeMs: 60_000 },
    rooms: function* () {
      return [`user:${(yield* User).id}`];
    },
    join: ({ room }) => Effect.succeed(room !== "doc:closed"),
    handlers: {
      ping: function* ({ socket }) {
        yield* socket.emit("user:u1", "pong", (yield* User).id);
      },
      // More than a client that does not read can take.
      fill: ({ input, socket }) =>
        Effect.forEach(
          Array.from({ length: input }),
          () => socket.emit("doc:flood", "fill", "x".repeat(60_000)),
          { discard: true },
        ),
      big: () => Effect.void,
    },
  });
  shop.action({
    name: "order",
    input: Schema.Struct({ id: Schema.String }),
    execute: ({ input }) => live.emit("doc:orders", "ordered", input.id),
  });
  shop.action({
    name: "kick",
    input: Schema.Struct({ room: Schema.String }),
    execute: ({ input }) => live.kick(input.room, { reason: "bye" }),
  });
  shop.action({
    name: "limited",
    method: "GET",
    rateLimit: { per: "ip", max: 2, windowMs: 60_000 },
    execute: ok,
  });
  let left = 0;
  shop.action({
    name: "left",
    method: "GET",
    execute: () => Effect.sync(() => left),
  });
  // A status that has no body, on an answer that has one.
  const BODILESS = [204, 205, 304];
  const statusOf = (request) =>
    Number(new URL(request.url).searchParams.get("status"));
  for (const status of BODILESS) {
    if (status !== 304)
      shop.action({
        name: `status-${status}`,
        method: "GET",
        status,
        execute: () => Effect.succeed("<text>"),
      });
    shop.action({
      name: `changed-${status}`,
      method: "GET",
      execute: () =>
        Effect.as(
          HttpEffect.appendPreResponseHandler((_, response) =>
            Effect.succeed(HttpServerResponse.setStatus(response, status)),
          ),
          "<text>",
        ),
    });
  }
  const early = Brick.Plugin({
    name: "test/early",
    app: ({ middleware }) =>
      middleware(({ request, set }) =>
        Effect.sync(() => {
          if (new URL(request.url).pathname !== "/early") return undefined;
          set.status = statusOf(request);
          return "<text>";
        }),
      ),
  });
  apps.live = app({
    services: [shop],
    plugins: [early()],
    docs: false,
    storage: Brick.Storage({ driver: Brick.memory() }),
  });
  apps.live.endpoint({
    method: "GET",
    path: "/cookies",
    handler: () =>
      Effect.succeed(
        new Response("ok", {
          headers: [
            ["set-cookie", "a=1; Path=/; HttpOnly"],
            ["set-cookie", "b=2; Expires=Wed, 21 Oct 2037 07:28:00 GMT"],
          ],
        }),
      ),
  });
  apps.live.endpoint({
    method: "GET",
    path: "/bodiless-status",
    handler: ({ request, set }) =>
      Effect.sync(() => {
        set.status = statusOf(request);
        return "<text>";
      }),
  });
  apps.live.endpoint({
    method: "GET",
    path: "/ticks",
    handler: ({ request }) =>
      Effect.sync(() => {
        request.signal.addEventListener("abort", () => left++);
        return new Response(
          new ReadableStream({
            start: (c) => c.enqueue(new TextEncoder().encode("tick")),
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }),
  });
  apps.live.endpoint({
    method: "POST",
    path: "/upload",
    streamBody: true,
    handler: ({ request }) =>
      Effect.promise(async () => {
        let bytes = 0;
        for await (const chunk of request.body) bytes += chunk.byteLength;
        return { bytes };
      }),
  });
  apps.live.endpoint({
    method: "POST",
    path: "/bodiless",
    streamBody: true,
    handler: ({ request }) =>
      Effect.succeed({ bodiless: request.body === null }),
  });
  apps.live.endpoint({
    method: "POST",
    path: "/echo",
    handler: ({ body }) => Effect.succeed({ body: body ?? null }),
  });
}

// `crud-wire.test.ts` and `resource-wire.test.ts`, on Postgres: SQLite runs on Bun alone for now.
const database = process.env.CONFORMANCE_DATABASE_URL;
if (database) {
  const articles = pgTable("articles", {
    id: serial("id").primaryKey(),
    name: text("name").notNull().unique(),
    note: text("note"),
    rank: integer("rank").notNull().default(0),
  });
  const orders = pgTable("orders", {
    id: serial("id").primaryKey(),
    owner: text("owner").notNull(),
    status: text("status").notNull(),
  });
  const db = Brick.Database("shop", {
    postgres: database,
    max: 3,
    tables: {
      articles,
      orders,
      outbox: Brick.outboxTable("postgres"),
      audit: Brick.auditTable("postgres"),
    },
  });
  class Actor extends Context.Service()("test/Actor") {}
  const Signed = Brick.Middleware({
    provides: Actor,
    resolve: ({ request }) =>
      Effect.succeed({ user: request.headers.get("x-user") }),
    identity: (actor) => (actor.user ? { id: actor.user } : null),
  });
  const crud = Brick.Service("blog", { database: db, middleware: [Signed] });
  Brick.crud(crud, {
    name: "article",
    table: articles,
    access: { guard: () => Effect.void },
    operations: { bulkCreate: true, bulkDelete: true },
    fields: {
      id: { read: true, filter: ["eq", "in", "gt"], sort: true },
      name: {
        read: true,
        create: true,
        update: true,
        filter: ["eq", "contains", "isNull"],
        sort: true,
      },
      note: { read: true, create: true, update: true, filter: ["isNull"] },
      rank: { read: true, create: true, filter: ["between"], sort: true },
    },
  });
  const shop = Brick.Service("shop", {
    database: db,
    middleware: [Signed],
    events: { shipped: Schema.Struct({ id: Schema.Number }) },
  });
  Brick.crud(shop, {
    name: "order",
    table: orders,
    access: { guard: () => Effect.void },
    fields: {
      id: { read: true, filter: ["eq"] },
      status: { read: true, create: true, update: true },
      owner: { read: true, create: true },
    },
    routes: { count: { path: "/total" } },
  });
  const order = shop.getResource("order");
  const scope = {
    scope: function* () {
      return eq(orders.owner, (yield* Actor).user ?? "");
    },
  };
  order.action({
    name: "archive",
    record: true,
    access: scope,
    output: Schema.Struct({ id: Schema.Number, status: Schema.String }),
    execute: ({ row }) => Effect.succeed({ id: row.id, status: row.status }),
  });
  class NotPaid extends Schema.TaggedError()(
    "NotPaid",
    { message: Schema.String },
    { httpApiStatus: 409 },
  ) {}
  order.command("ship", {
    errors: [NotPaid],
    access: scope,
    decide: (row) =>
      row.status !== "paid"
        ? new NotPaid({ message: "Only paid orders can ship" })
        : { set: { status: "shipped" }, emit: { shipped: { id: row.id } } },
  });
  const feed = socket(shop, {
    name: "feed",
    public: true,
    input: {},
    output: { shipped: Schema.Number },
    rooms: () => Effect.succeed(["doc:shipped"]),
    handlers: {},
  });
  shop.listener({
    name: "all",
    on: "*",
    run: ({ name, payload }) =>
      name === "shop.shipped"
        ? feed.emit("doc:shipped", "shipped", payload.id)
        : Effect.void,
  });
  apps.db = app({
    services: [crud, shop],
    layer: Layer.effectDiscard(Brick.syncSchema(db)).pipe(
      Layer.provide(db.layer),
    ),
    docs: false,
  });
}

const ports = {};
await Promise.all(
  Object.entries(apps).map(async ([name, one]) => {
    one.endpoint(who);
    ports[name] = await listenOwn((port) => one.listen(port));
  }),
);

// `createServer` of `@brickkit/core/node`: a server that the host listens on.
const service = Brick.Service("hosted");
service.action({ name: "go", execute: ok });
const hosted = app({ services: [service], endpoints: [who] });
let listened;
ports.hosted = await listenOwn((port) => {
  const server = brickServer(hosted);
  listened = server.listening;
  return new Promise((resolve, reject) =>
    server.once("error", reject).listen(port, resolve),
  );
});
apps.hosted = hosted;

await Promise.all(Object.values(apps).map((one) => one.start()));
console.log(JSON.stringify({ ports, listened }));

const commands = createInterface({ input: process.stdin });
commands.on("line", async (name) => {
  void apps[name].stop().then(() => console.log(`stopped ${name}`));
  while (!apps[name].rawSockets().draining)
    await new Promise((resolve) => setTimeout(resolve, 5));
  console.log(`draining ${name}`);
});
// No `process.exit`: the process ends when nothing is left open.
process.once("SIGTERM", async () => {
  commands.close();
  process.stdin.destroy();
  await Promise.all(Object.values(apps).map((one) => one.stop()));
});
