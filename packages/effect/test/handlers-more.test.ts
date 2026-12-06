import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Layer, Schema } from "effect";
import {
  Sensitive,
  brick,
  crud,
  defineDatabase,
  defineListener,
  definePatch,
  definePlugin,
  defineSchedule,
  defineService,
  getHostHooks,
  spanStore,
  type PluginHookArgs,
} from "../src";
import { json } from "./crud-helpers";
import { get, postJson, track } from "./helpers";
import { openSocket } from "./socket-helpers";

beforeEach(() => spanStore.clear());

const spanNames = () => spanStore.spans().map((span) => span.name);
const run = <A>(effect: Effect.Effect<A, any, any>) =>
  Effect.runPromise(effect as Effect.Effect<A>);

const orders = sqliteTable("orders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  owner: text("owner").notNull(),
  status: text("status").notNull(),
});
const ddl = [
  "create table orders (id integer primary key autoincrement, owner text not null, status text not null)",
  "insert into orders (owner, status) values ('ada', 'paid'), ('bob', 'paid')",
];

describe("CRUD and resource actions", () => {
  // The Effect forms of these callbacks are covered by crud.test.ts and resource-actions.test.ts.
  function shop() {
    const handle = defineDatabase({ tables: { orders }, sqlite: ":memory:" });
    const migrate = Layer.effectDiscard(
      Effect.flatMap(handle.Database, (db: any) =>
        Effect.forEach(ddl, (statement) => db.run(sql.raw(statement))),
      ),
    ).pipe(Layer.provide(handle.layer)) as Layer.Layer<never, any, never>;
    const service = defineService("orderBilling", {
      database: handle,
      context: ({ request }) =>
        Effect.succeed({ user: request.headers.get("x-user") }),
    });
    const order: any = service.resource({ name: "order", table: orders });
    const seen: string[] = [];
    crud(service, {
      name: "order",
      table: orders,
      access: {
        // A destructured authorize does not check against a resolved field's include on the Effect form either, so type it loosely.
        authorize: function* ({ ctx }: any) {
          yield* Effect.void;
          return ctx.user != null;
        },
        scope: function* ({ ctx, operation }) {
          yield* Effect.void;
          return operation === "create"
            ? undefined
            : eq(orders.owner, ctx.user as string);
        },
      },
      fields: {
        id: { read: true },
        owner: { create: true },
        status: {
          read: true,
          create: true,
          scrub: function* ({ value }) {
            yield* Effect.void;
            return `~${value}`;
          },
        },
        tag: {
          read: true,
          schema: Schema.String,
          resolve: function* ({ rows }) {
            yield* Effect.void;
            return rows.map((row) => `#${row.id}`);
          },
        },
      },
      hooks: {
        beforeCreate: function* ({ data }) {
          yield* Effect.void;
          seen.push(`before ${String(data.status)}`);
        },
        afterCommit: function* ({ operation }) {
          yield* Effect.void;
          seen.push(`commit ${operation}`);
        },
      },
    });
    order.action({
      name: "archive",
      record: true,
      input: Schema.Struct({ reason: Schema.String }),
      output: Schema.Struct({ id: Schema.Number, reason: Schema.String }),
      authorize: function* ({ ctx }: any) {
        yield* Effect.void;
        return ctx.user != null;
      },
      access: {
        scope: function* ({ ctx }: any) {
          yield* Effect.void;
          return eq(orders.owner, ctx.user);
        },
      },
      execute: function* ({ input, row }: any) {
        yield* Effect.void;
        return { id: row.id, reason: input.reason };
      },
    });
    order.command("close", {
      authorize: function* ({ ctx }: any) {
        yield* Effect.void;
        return ctx.user != null;
      },
      access: {
        scope: function* ({ ctx }: any) {
          yield* Effect.void;
          return eq(orders.owner, ctx.user);
        },
      },
      decide: () => ({ set: { status: "closed" } }),
    });
    const app = track(
      brick({
        services: [service],
        layer: migrate,
        docs: false,
        requestLogging: false,
        telemetry: true,
      }),
    );
    const call = async (
      method: string,
      path: string,
      user?: string,
      body?: unknown,
    ) => {
      const response = await json(
        app,
        method,
        `/api/order-billing/order${path}`,
        body,
        user ? { "x-user": user } : {},
      );
      return [response.status, await response.json()];
    };
    return { call, seen };
  }

  it("runs generator access, fields, hooks, a record action and a command", async () => {
    const { call, seen } = shop();
    // authorize refuses an anonymous call, scope hides bob's row from ada, scrub and resolve shape what she reads.
    expect((await call("POST", "/query", undefined, {}))[0]).toBe(401);
    expect(await call("POST", "/query", "ada", { include: ["tag"] })).toEqual([
      200,
      {
        items: [{ id: 1, status: "~paid", tag: "#1" }],
        limit: 20,
        offset: 0,
      },
    ]);
    expect(
      (await call("POST", "", "ada", { owner: "ada", status: "new" }))[0],
    ).toBe(200);
    expect(seen).toEqual(["before new", "commit create"]);
    // A record action: the row loads through its own scope.
    expect(await call("POST", "/1/archive", "ada", { reason: "done" })).toEqual(
      [200, { id: 1, reason: "done" }],
    );
    expect((await call("POST", "/2/archive", "ada", { reason: "x" }))[0]).toBe(
      404,
    );
    expect(
      (await call("POST", "/1/archive", undefined, { reason: "x" }))[0],
    ).toBe(401);
    // A command.
    expect((await call("POST", "/1/close", "ada", {}))[0]).toBe(200);
    expect((await call("POST", "/2/close", "ada", {}))[0]).toBe(404);
    expect((await call("POST", "/1/close", undefined, {}))[0]).toBe(401);
  });

  it("records one span per generator callback", async () => {
    const { call } = shop();
    await call("POST", "/query", "ada", { include: ["tag"] });
    await call("POST", "", "ada", { owner: "ada", status: "new" });
    await call("POST", "/1/archive", "ada", { reason: "done" });
    await call("POST", "/1/close", "ada", {});
    expect(spanNames()).toEqual(
      expect.arrayContaining([
        "orderBilling.order.authorize",
        "orderBilling.order.scope",
        "orderBilling.order.status.scrub",
        "orderBilling.order.tag.resolve",
        "orderBilling.order.beforeCreate",
        "orderBilling.order.afterCommit",
        "orderBilling.order.archive",
        "orderBilling.order.archive.authorize",
        "orderBilling.order.archive.scope",
        "orderBilling.order.close.authorize",
        "orderBilling.order.close.scope",
      ]),
    );
  });
});

describe("events, schedules and patches", () => {
  const delivery = {
    name: "user.create",
    payload: { id: 1 },
    deliveryId: "d1",
    attempt: 1,
  } as any;

  it("runs a generator listener and schedule as an Effect", async () => {
    const calls: string[] = [];
    const listener = defineListener({
      name: "welcome",
      on: "user.create",
      run: function* ({ payload, deliveryId }) {
        yield* Effect.void;
        calls.push(`listener ${deliveryId} ${JSON.stringify(payload)}`);
      },
    });
    const schedule = defineSchedule({
      name: "report",
      every: "1h",
      run: function* ({ runKey }) {
        yield* Effect.void;
        calls.push(`schedule ${runKey}`);
      },
    });
    await run(listener.run(delivery));
    await run(
      schedule.run({
        schedule: "report",
        slot: "s1",
        trigger: "manual",
        attempt: 1,
        runKey: "report:s1",
      }),
    );
    expect(calls).toEqual(['listener d1 {"id":1}', "schedule report:s1"]);
  });

  it("runs a generator patch as an Effect", async () => {
    const seen: unknown[] = [];
    const patch = definePatch({
      name: "2026-12-07 generator",
      run: function* (db) {
        yield* Effect.void;
        seen.push(db);
        return "done";
      },
    });
    expect(await run(patch.run("db"))).toBe("done");
    expect(seen).toEqual(["db"]);
  });
});

describe("plugins, endpoints and app hooks", () => {
  it("runs generator plugin hooks, endpoints and lifecycle hooks", async () => {
    const calls: string[] = [];
    const hooked = definePlugin({
      name: "@acme/hooked",
      resource: ({ hooks }) => {
        hooks.afterCreate(function* ({ row }) {
          yield* Effect.void;
          calls.push(`hook ${String(row.id)}`);
        });
        return {};
      },
    });
    const served = definePlugin({
      name: "@acme/served",
      service: ({ routes }) => {
        routes.endpoint({
          name: "hook",
          path: "/hook",
          method: "POST",
          handler: function* () {
            yield* Effect.void;
            return { ok: true };
          },
        });
        return {};
      },
      app: ({ on, middleware }) => {
        on("start", function* () {
          yield* Effect.void;
          calls.push("start");
        });
        on("stop", function* () {
          yield* Effect.void;
          calls.push("stop");
        });
        middleware(function* ({ request }) {
          yield* Effect.void;
          return new URL(request.url).pathname === "/blocked"
            ? new Response("no", { status: 418 })
            : undefined;
        });
      },
    });
    const pages = sqliteTable("gen_pages", { id: text("id").primaryKey() });
    const database = defineDatabase({ tables: { pages }, sqlite: ":memory:" });
    const service = defineService("pages", { database });
    const page = service.resource({ name: "page", table: pages, id: pages.id });
    page.use(hooked());
    service.use(served());
    const app = track(
      brick({ services: [service], requestLogging: false, docs: false }),
    );
    const [hook] = getHostHooks(page)!.afterCreate!;
    await run(
      hook!({
        ctx: {},
        tx: {},
        resource: page,
        row: { id: 1 },
      } as PluginHookArgs["afterCreate"]),
    );
    expect((await get(app, "/blocked")).status).toBe(418);
    expect(await (await postJson(app, "/api/pages/hook")).json()).toEqual({
      ok: true,
    });
    await app.start();
    await app.stop();
    expect(calls).toEqual(["hook 1", "start", "stop"]);
  });

  it("runs a generator endpoint, onResponse and onError", async () => {
    const seen: string[] = [];
    const app = track(
      brick({
        services: [],
        requestLogging: false,
        onResponse: function* ({ headers }) {
          yield* Effect.void;
          headers.set("x-seen", "1");
        },
        onError: function* ({ error }) {
          yield* Effect.void;
          seen.push(String((error as Error).message));
        },
      }),
    );
    app.endpoint({
      method: "GET",
      path: "/gen",
      handler: function* ({ params }) {
        yield* Effect.void;
        return { params };
      },
    });
    app.endpoint({
      method: "GET",
      path: "/boom",
      handler: () => Effect.die(new Error("boom")),
    });
    const ok = await get(app, "/gen");
    expect(await ok.json()).toEqual({ params: {} });
    expect(ok.headers.get("x-seen")).toBe("1");
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await get(app, "/boom")).status).toBe(500);
    } finally {
      log.mockRestore();
    }
    expect(seen).toEqual(["boom"]);
  });
});

describe("reveal", () => {
  it("runs a generator reveal for each sensitive field", async () => {
    const service = defineService("vault");
    service.action({
      name: "read",
      input: Schema.Struct({ allow: Schema.Boolean }),
      output: Schema.Struct({
        name: Schema.String,
        secret: Schema.optional(Sensitive(Schema.String)),
      }),
      reveal: function* ({ input }) {
        yield* Effect.void;
        return input.allow;
      },
      execute: () => Effect.succeed({ name: "n", secret: "s" }),
    });
    const app = track(brick({ services: [service], requestLogging: false }));
    expect(
      await (await postJson(app, "/api/vault/read", { allow: true })).json(),
    ).toEqual({ name: "n", secret: "s" });
    expect(
      await (await postJson(app, "/api/vault/read", { allow: false })).json(),
    ).toEqual({ name: "n" });
  });
});

describe("raw sockets", () => {
  it("runs generator callbacks", async () => {
    const service = defineService("calls");
    const events: string[] = [];
    service.rawSocket({
      name: "feed",
      authorize: function* () {
        yield* Effect.void;
        return true;
      },
      state: function* () {
        yield* Effect.void;
        return { count: 0 };
      },
      open: function* ({ socket }) {
        yield* Effect.void;
        events.push("open");
        yield* socket.send("hello");
      },
      message: function* ({ data, socket }) {
        yield* Effect.void;
        events.push(`message ${String(data)} ${socket.state.count}`);
        yield* socket.send("pong");
      },
      close: function* () {
        yield* Effect.void;
        events.push("close");
      },
    });
    const app = track(
      brick({ services: [service], requestLogging: false, docs: false }),
    );
    app.listen(0);
    const ws = await openSocket(
      `http://localhost:${app.server!.port}/api/calls/feed`,
    );
    const frames: string[] = [];
    ws.addEventListener("message", ({ data }) => frames.push(String(data)));
    ws.send("ping");
    for (let wait = 0; wait < 100 && frames.length < 2; wait++)
      await Bun.sleep(5);
    ws.close();
    for (let wait = 0; wait < 100 && !events.includes("close"); wait++)
      await Bun.sleep(5);
    expect(frames).toEqual(["hello", "pong"]);
    expect(events).toEqual(["open", "message ping 0", "close"]);
  });
});
