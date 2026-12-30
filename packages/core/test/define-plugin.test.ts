import { describe, expect, it, spyOn } from "bun:test";
import { getTableName, sql } from "drizzle-orm";
import { getTableConfig as pgTableConfig } from "drizzle-orm/pg-core";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Layer, Schema } from "effect";
import * as Brick from "../src";
import { version } from "../package.json";
import { OUTBOX_DDL, SCHEDULES_DDL } from "./events-helpers";
import { get, postJson, track } from "./helpers";
import { waitFor } from "./socket-helpers";
import { schedule, scheduleTable } from "../../schedules/src";
import { socket } from "../../sockets/src";

class Labeller extends Context.Service<Labeller, { label: string }>()(
  "test/define-plugin/Labeller",
) {}

const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
  Effect.runPromise(effect as Effect.Effect<A, E>);

const pages = sqliteTable("dp_pages", { id: text("id").primaryKey() });
const sqlite = () =>
  Brick.Database("sqlite", { tables: { pages }, sqlite: ":memory:" });
function host(engine: "sqlite" | "postgres" = "sqlite") {
  // Postgres is only built here, never connected; typed as SQLite for brevity.
  const database =
    engine === "sqlite"
      ? sqlite()
      : (Brick.Database("main", {
          tables: { pages },
          postgres: "postgres://unused",
        }) as unknown as ReturnType<typeof sqlite>);
  const service = Brick.Service("pages", { database });
  const page = service.resource({ name: "page", table: pages, id: pages.id });
  return { database, service, page };
}

const withDefault = <S extends Schema.Top>(schema: S, value: S["Type"]) =>
  schema.pipe(Schema.withDecodingDefault(Effect.succeed(value)));

const notes = Brick.Plugin({
  name: "@acme/brick-notes",
  brick: ">=0.10.0",
  options: Schema.Struct({
    maxLength: withDefault(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      2000,
    ),
    access: withDefault(
      Schema.Literals(["public", "signed-in"]),
      "signed-in" as const,
    ),
  }),
  tables: ({ table, text, timestamp }) => ({
    notes: table("notes", {
      id: text("id").primaryKey(),
      targetId: text("target_id").notNull(),
      createdAt: timestamp("created_at").notNull(),
    }),
    tags: table("tags", { id: text("id").primaryKey() }),
  }),
  resource: ({ options, tables }) => ({
    noteOptions: options,
    noteTables: tables,
  }),
});

describe("satisfiesRange", () => {
  it.each([
    ["0.11.0", "^0.11.0", true],
    ["0.11.4", "^0.11.0", true],
    ["0.12.1", "^0.11.0", false],
    ["0.10.9", "^0.11.0", false],
    ["1.4.0", "^1.2.0", true],
    ["2.0.0", "^1.2.0", false],
    ["0.11.5", "~0.11.2", true],
    ["0.12.0", "~0.11.2", false],
    ["0.12.0", ">=0.11 <0.13", true],
    ["0.13.0", ">=0.11 <0.13", false],
    ["0.11.7", "0.11.x", true],
    ["0.12.1", "^0.10.0 || ^0.12.0", true],
    ["5.0.0", "*", true],
    ["0.11.0-beta.2", "^0.11.0", true],
    // A partial version stands for its whole minor or major.
    ["0.12.5", ">0.12", false],
    ["0.13.0", ">0.12", true],
    ["0.12.5", "<=0.12", true],
    ["0.13.0", "<=0.12", false],
    ["1.5.0", ">1", false],
    ["2.0.0", ">1", true],
    ["1.5.0", "<=1", true],
    ["0.12.5", ">0.12.4", true],
    ["0.12.4", ">0.12.4", false],
  ])("%s in %s is %s", (version, range, expected) => {
    expect(Brick.satisfiesRange(version, range)).toBe(expected);
  });
});

describe("Brick.Plugin manifest", () => {
  it("rejects an unsupported Brick version, naming both", () => {
    const old = Brick.Plugin({
      name: "@acme/brick-old",
      brick: "^0.0.1",
      resource: () => ({}),
    });
    expect(() => old()).toThrow(
      `@acme/brick-old supports Brick ^0.0.1; this app runs ${version}`,
    );
  });

  it("fills option defaults and names the plugin and option on bad values", () => {
    const { page } = host();
    const api = page.use(notes({ maxLength: 500 }));
    expect(api.noteOptions).toEqual({ maxLength: 500, access: "signed-in" });
    expect(() => notes({ maxLength: 0 })).toThrow(
      /@acme\/brick-notes: option "maxLength"/,
    );
    // @ts-expect-error not one of the literals
    expect(() => notes({ access: "everyone" })).toThrow(
      /@acme\/brick-notes: option "access"/,
    );
    const none = Brick.Plugin({ name: "@acme/none", resource: () => ({}) });
    expect(() => none({ extra: 1 })).toThrow("@acme/none takes no options");
  });

  it("checks requires on the same host", () => {
    const base = Brick.Plugin({ name: "@acme/base", resource: () => ({}) });
    const needsBase = Brick.Plugin({
      name: "@acme/needs-base",
      requires: ["@acme/base"],
      resource: () => ({ ok: true }),
    });
    const { page, service } = host();
    expect(() => page.use(needsBase())).toThrow(
      '@acme/needs-base requires @acme/base, installed on resource "page" before it',
    );
    const other = service.resource({
      name: "other",
      table: sqliteTable("dp_other", { id: text("id").primaryKey() }),
    });
    other.use(base());
    expect(() => page.use(needsBase())).toThrow(/requires @acme\/base/);
    expect(page.use(base()).use(needsBase()).ok).toBe(true);
  });

  it("refuses a host the plugin has no part for", () => {
    const { service } = host();
    expect(() => service.use(notes())).toThrow(
      "@acme/brick-notes cannot be installed on a service; use resource.use()",
    );
    expect(() =>
      Brick.App({ services: [service], plugins: [notes()] }),
    ).toThrow(
      "@acme/brick-notes cannot be installed on the app; use resource.use()",
    );
    expect(() => Brick.Plugin({ name: "@acme/empty" })).toThrow(
      'Plugin "@acme/empty" needs a resource, service or app part to install',
    );
  });

  it("lists its capabilities for the directory and lint", () => {
    const listed = Brick.Plugin({
      name: "@acme/brick-mod",
      description: "A mod",
      brick: "^0.16.0",
      app: () => {},
    });
    expect(listed.info).toMatchObject({
      name: "@acme/brick-mod",
      description: "A mod",
      brick: "^0.16.0",
      capabilities: ["app"],
    });
    expect(notes.info.capabilities).toEqual(["tables", "resource"]);
  });
});

describe("plugin tables", () => {
  it("prefixes names, joins the host database and works with its queries (sqlite)", async () => {
    const { database, service, page } = host();
    const api = page.use(notes());
    expect(getTableName(api.noteTables.notes)).toBe("page_notes");
    expect(getTableName(api.noteTables.tags)).toBe("page_notes_tags");
    expect(Object.keys(database.tables)).toEqual([
      "pages",
      "page_notes",
      "page_notes_tags",
    ]);
    const migrate = Layer.effectDiscard(
      Effect.flatMap(database.Database, (db) =>
        db.run(
          sql`create table page_notes (id text primary key, target_id text not null, created_at integer not null)`,
        ),
      ),
    ).pipe(Layer.provide(database.layer));
    service.action({
      name: "write",
      execute: ({ ctx }) =>
        Effect.gen(function* () {
          yield* ctx.db.insert(api.noteTables.notes).values({
            id: "n1",
            targetId: "p1",
            createdAt: new Date(1_700_000_000_000),
          });
          const [row] = yield* ctx.db.select().from(api.noteTables.notes);
          return row!.createdAt.getTime();
        }).pipe(Effect.orDie),
    });
    const app = track(
      Brick.App({ services: [service], layer: migrate, requestLogging: false }),
    );
    expect(await (await postJson(app, "/api/pages/write")).text()).toBe(
      "1700000000000",
    );
  });

  it("uses the install prefix and refuses a clash", () => {
    const { database, service, page } = host();
    const api = page.use(notes({}, { prefix: "blog_" }));
    expect(getTableName(api.noteTables.notes)).toBe("blog_notes");
    const second = service.resource({
      name: "second",
      table: sqliteTable("dp_second", { id: text("id").primaryKey() }),
    });
    const before = Object.keys(database.tables);
    expect(() => second.use(notes({}, { prefix: "blog_" }))).toThrow(
      /table "blog_notes" clashes/,
    );
    expect(Object.keys(database.tables)).toEqual(before);
  });

  it("drops the tables of an install whose host setup fails", () => {
    const { database, service, page } = host();
    const before = Object.keys(database.tables);
    const failing = Brick.Plugin({
      name: "@acme/failing",
      service: () => {
        page.use(notes());
        throw new Error("failed");
      },
    });
    expect(() => service.use(failing())).toThrow("failed");
    expect(Object.keys(database.tables)).toEqual(before);
    expect("noteTables" in page).toBe(false);
  });

  it("builds Postgres tables for a Postgres host", () => {
    const { page } = host("postgres");
    const api = page.use(notes());
    const config = pgTableConfig(api.noteTables.notes as never);
    expect(config.name).toBe("page_notes");
    expect(
      config.columns.find((c) => c.name === "created_at")?.getSQLType(),
    ).toBe("timestamp with time zone");
  });

  it("needs a host database", () => {
    const bare = Brick.Service("bare");
    const thing = bare.resource({ name: "thing", table: pages, id: pages.id });
    expect(() => thing.use(notes())).toThrow(
      '@acme/brick-notes owns tables, so service "bare" needs a database',
    );
  });
});

describe("plugin hooks", () => {
  it("stores a plugin's hooks on its host, and they can use the app's services", async () => {
    const seen: string[] = [];
    const audit = Brick.Plugin({
      name: "@acme/brick-audit",
      resource: ({ hooks }) => {
        hooks.afterCreate(({ row }) =>
          Effect.gen(function* () {
            const { label } = yield* Labeller;
            seen.push(`${label}:${row.id}`);
          }),
        );
        return {};
      },
    });
    const { page, service } = host();
    expect(Brick.getHostHooks(page)).toBeUndefined();
    page.use(audit());
    const [hook] = Brick.getHostHooks(page)!.afterCreate!;
    await run(
      hook!({
        ctx: {},
        tx: {},
        resource: page,
        row: { id: 1 },
      } as Brick.PluginHookArgs["afterCreate"]).pipe(
        Effect.provideService(Labeller, { label: "audit" }),
      ),
    );
    expect(seen).toEqual(["audit:1"]);
    expect(Brick.getHostHooks(service)).toBeUndefined();
  });
});

describe("app part and lifecycle", () => {
  it("starts in install order, stops in reverse, with middleware", async () => {
    const calls: string[] = [];
    const lifecycle = (name: string) =>
      Brick.Plugin({
        name,
        options: Schema.Struct({
          label: Schema.String.pipe(
            Schema.withDecodingDefault(Effect.succeed(name)),
          ),
        }),
        app: ({ on, options }) => {
          on(
            "start",
            Effect.fn(function* () {
              yield* Effect.sleep(1);
              calls.push(`start ${options.label}`);
            }),
          );
          on("stop", () =>
            Effect.sync(() => void calls.push(`stop ${options.label}`)),
          );
        },
        resource: () => ({}),
      });
    const first = lifecycle("@acme/first");
    const blocker = Brick.Plugin({
      name: "@acme/blocker",
      app: ({ middleware }) => {
        middleware(({ request }) =>
          Effect.succeed(
            new URL(request.url).pathname === "/blocked"
              ? new Response("no", { status: 418 })
              : undefined,
          ),
        );
        middleware(({ request, set }) =>
          Effect.sync(() => {
            if (new URL(request.url).pathname !== "/json") return undefined;
            set.status = 202;
            set.headers["x-mw"] = "1";
            return { ok: true };
          }),
        );
        middleware(({ request }) =>
          new URL(request.url).pathname === "/broken"
            ? Effect.fail("boom")
            : Effect.void,
        );
      },
    });
    const { service, page } = host();
    page.use(first());
    const app = track(
      Brick.App({
        services: [service],
        requestLogging: false,
        plugins: [lifecycle("@acme/second")(), blocker()],
      }),
    );
    expect(
      app.definition.plugins.map(({ name, scope }) => [name, scope]),
    ).toEqual([
      ["@acme/first", "resource"],
      ["@acme/second", "app"],
      ["@acme/blocker", "app"],
    ]);
    expect((await get(app, "/blocked")).status).toBe(418);
    const json = await get(app, "/json");
    expect(json.status).toBe(202);
    expect(json.headers.get("x-mw")).toBe("1");
    expect(await json.json()).toEqual({ ok: true });
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await get(app, "/broken")).status).toBe(500);
    } finally {
      log.mockRestore();
    }
    expect((await get(app, "/_health")).status).toBe(200);
    await Promise.all([app.start(), app.start()]);
    await app.stop();
    expect(calls).toEqual([
      "start @acme/first",
      "start @acme/second",
      "stop @acme/second",
      "stop @acme/first",
    ]);
  });

  it("refuses a plugin passed to Brick.App() that a resource already installed", () => {
    const audit = Brick.Plugin({
      name: "@acme/audit",
      app: () => {},
      resource: () => ({}),
    });
    const { service, page } = host();
    const instance = audit();
    page.use(instance);
    for (const again of [instance, audit()])
      expect(() =>
        Brick.App({
          services: [service],
          requestLogging: false,
          plugins: [again],
        }),
      ).toThrow(
        `Plugin @acme/audit is already installed with ${service.name}.${page.name}.use(), which runs its app part too; remove it from Brick.App({ plugins })`,
      );
    const onApp = Brick.Plugin({ name: "@acme/app", app: () => {} });
    expect(() =>
      Brick.App({ services: [], plugins: [onApp(), onApp()] }),
    ).toThrow("Plugin @acme/app is installed on the app twice");
    expect(() => Brick.App({ services: [], plugins: [{} as never] })).toThrow(
      "Brick.App({ plugins }) takes instances from Brick.Plugin()",
    );
  });

  it("a plugin never starts once the app stops, however late its layer is ready", async () => {
    // Each round lets the layer end one step later, while the app stops.
    for (let steps = 0; steps < 30; steps++) {
      const calls: string[] = [];
      const { promise, resolve } = Promise.withResolvers<void>();
      const plugin = Brick.Plugin({
        name: "@acme/late",
        app: ({ on }) => {
          on("start", () => Effect.sync(() => void calls.push("start")));
          on("stop", () => Effect.sync(() => void calls.push("stop")));
        },
      });
      const app = Brick.App({
        services: [],
        plugins: [plugin()],
        layer: Layer.effectDiscard(Effect.promise(() => promise)),
        sockets: {
          broker: {
            // `stop` calls it just before it stops the plugins.
            close: () => {
              void (async () => {
                for (let i = 0; i < steps; i++) await Promise.resolve();
                resolve();
              })();
            },
          } as never,
        },
      });
      const started = app.start().then(
        () => "ready",
        () => "refused",
      );
      await app.stop();
      expect([steps, await started, calls]).toEqual([steps, "refused", []]);
    }
  });

  it("a failed start stops what started and rethrows", async () => {
    const calls: string[] = [];
    const ok = Brick.Plugin({
      name: "@acme/ok",
      app: ({ on }) => {
        on("start", () => Effect.sync(() => void calls.push("start ok")));
        on("stop", () => Effect.sync(() => void calls.push("stop ok")));
      },
    });
    const broken = Brick.Plugin({
      name: "@acme/broken",
      requires: ["@acme/ok"],
      app: ({ on }) => {
        on("start", () => Effect.fail(new Error("no connection")));
        on("stop", () => Effect.sync(() => void calls.push("stop broken")));
      },
    });
    expect(() =>
      Brick.App({ services: [], plugins: [broken(), ok()] }),
    ).toThrow(
      "@acme/broken requires @acme/ok, installed in Brick.App({ plugins }) before it",
    );
    const app = track(
      Brick.App({
        services: [],
        requestLogging: false,
        plugins: [ok(), broken()],
      }),
    );
    await expect(app.start()).rejects.toThrow("no connection");
    expect(calls).toEqual(["start ok", "stop ok"]);
  });

  const broken = Brick.Plugin({
    name: "@acme/broken",
    app: ({ on }) => on("start", () => Effect.fail(new Error("no connection"))),
  });

  it("listen refuses to serve when a plugin fails to start", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    const app = Brick.App({
      services: [],
      requestLogging: false,
      plugins: [broken()],
    });
    try {
      const server = app.listen(0);
      const url = `http://localhost:${server.port}/openapi.json`;
      for (let wait = 0; wait < 100 && !logged.mock.calls.length; wait++)
        await Bun.sleep(5);
      expect(logged).toHaveBeenCalled();
      await expect(fetch(url)).rejects.toThrow();
    } finally {
      logged.mockRestore();
      await app.stop();
    }
  });

  it("listen serves once the plugins have started", async () => {
    const calls: string[] = [];
    const slow = Brick.Plugin({
      name: "@acme/slow",
      app: ({ on }) => {
        on(
          "start",
          Effect.fn(function* () {
            yield* Effect.sleep(20);
            calls.push("started");
          }),
        );
        on("stop", () => Effect.sync(() => void calls.push("stopped")));
      },
    });
    const app = Brick.App({
      services: [],
      requestLogging: false,
      plugins: [slow()],
    });
    const server = app.listen(0);
    try {
      const response = await fetch(`http://localhost:${server.port}/_health`);
      expect(response.status).toBe(200);
      expect(calls).toEqual(["started"]);
    } finally {
      await app.stop();
    }
    expect(calls).toEqual(["started", "stopped"]);
  });

  it("warns once when app.fetch serves an app nothing started", async () => {
    const calls: string[] = [];
    const hooked = Brick.Plugin({
      name: "@acme/hooked",
      app: ({ on }) => {
        on("start", () => Effect.sync(() => void calls.push("started")));
      },
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const mounted = track(
      Brick.App({ services: [], requestLogging: false, plugins: [hooked()] }),
    );
    await mounted.fetch("http://localhost/_health");
    await mounted.fetch("http://localhost/_health");
    expect(calls).toEqual([]);
    expect(warn.mock.calls).toEqual([
      [
        "[Brick] app.fetch serves requests, but nothing started the app, so plugin start hooks do not run. Call `await app.start()` before serving.",
      ],
    ]);
    const started = track(
      Brick.App({ services: [], requestLogging: false, plugins: [hooked()] }),
    );
    await started.start();
    await started.fetch("http://localhost/_health");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("serve rejects, and serves nothing, when a plugin fails to start", async () => {
    const app = Brick.App({
      services: [],
      requestLogging: false,
      plugins: [broken()],
    });
    try {
      await expect(app.serve({ port: 0 })).rejects.toThrow("no connection");
      expect(app.server).toBeUndefined();
    } finally {
      await app.stop();
    }
  });

  it("holds a socket upgrade until the plugins have started", async () => {
    let started = false;
    let seenAtUpgrade: boolean | undefined;
    const slow = Brick.Plugin({
      name: "@acme/slow",
      app: ({ on }) =>
        on(
          "start",
          Effect.fn(function* () {
            yield* Effect.sleep(100);
            started = true;
          }),
        ),
    });
    const service = Brick.Service("chat");
    socket(service, {
      name: "live",
      input: {},
      output: {},
      allowMissingOrigin: true,
      handlers: {},
      guard: () =>
        Effect.sync(() => {
          seenAtUpgrade = started;
        }),
    });
    const app = track(
      Brick.App({
        services: [service],
        docs: false,
        requestLogging: false,
        plugins: [slow()],
      }),
    );
    const ws = new WebSocket(
      `ws://localhost:${app.listen(0).port}/api/chat/live`,
    );
    await new Promise((resolve) => (ws.onopen = resolve));
    ws.close();
    expect(seenAtUpgrade).toBe(true);
  });

  it("releases the app's layer when a plugin fails to start in listen", async () => {
    let released = false;
    const layer = Layer.effectDiscard(
      Effect.addFinalizer(() => Effect.sync(() => void (released = true))),
    );
    const logged = spyOn(console, "error").mockImplementation(() => {});
    const app = Brick.App({
      services: [],
      requestLogging: false,
      layer,
      plugins: [broken()],
    });
    try {
      app.listen(0);
      await waitFor(() => released);
    } finally {
      logged.mockRestore();
      await app.stop();
    }
  });

  it("stops the plugins even when a socket dispose fails", async () => {
    const calls: string[] = [];
    const service = Brick.Service("chat");
    socket(service, {
      name: "live",
      input: {},
      output: {},
      allowMissingOrigin: true,
      handlers: {},
    });
    const plugin = Brick.Plugin({
      name: "@acme/ok",
      app: ({ on }) =>
        on("stop", () => Effect.sync(() => void calls.push("stop"))),
    });
    const app = Brick.App({
      services: [service],
      docs: false,
      requestLogging: false,
      plugins: [plugin()],
      sockets: {
        broker: {
          publish() {},
          subscribe: () => () => {},
          close: () => Promise.reject(new Error("broker down")),
        },
      },
    });
    await app.start();
    await expect(app.stop()).rejects.toThrow("broker down");
    expect(calls).toEqual(["stop"]);
  });

  it("a second listen call stops the server the first opened", async () => {
    const app = track(Brick.App({ services: [], requestLogging: false }));
    const first = app.listen(0);
    app.listen(0);
    await app.stop();
    await expect(fetch(new URL("/_health", first.url))).rejects.toThrow();
  });
});

describe("plugin services", () => {
  class Mailer extends Context.Service<Mailer, { send(to: string): string }>()(
    "test/define-plugin/Mailer",
  ) {}
  const mailer = (from: string) =>
    Layer.succeed(Mailer, { send: (to) => `${from}:${to}` });
  const post = async (
    app: Pick<Brick.App, "handle">,
    path: string,
    body: unknown = {},
  ) => (await postJson(app, path, body)).json();

  const started: string[] = [];
  const notify = Brick.Plugin({
    name: "@acme/brick-notify",
    service: ({ service }) => {
      service.action({
        name: "notifySend",
        input: Schema.Struct({ to: Schema.String }),
        execute: function* ({ input }) {
          const { send } = yield* Mailer;
          return { sent: send(input.to) };
        },
      });
    },
    resource: ({ resource, routes }) => {
      routes.action({
        name: "mail",
        method: "POST",
        path: "/mail",
        execute: function* () {
          return { sent: (yield* Mailer).send(resource.name) };
        },
      });
      routes.endpoint({
        name: "hook",
        path: "/hook",
        method: "POST",
        handler: function* () {
          return { sent: (yield* Mailer).send("endpoint") };
        },
      });
      return {};
    },
    app: ({ on }) => {
      on("start", function* () {
        started.push((yield* Mailer).send("start"));
      });
    },
  });

  it("gives the plugin's actions the services of the app's layer", async () => {
    const service = Brick.Service("mail");
    service.use(notify());
    const app = track(
      Brick.App({
        services: [service],
        layer: mailer("app"),
        requestLogging: false,
        docs: false,
      }),
    );
    expect(await post(app, "/api/mail/notify-send", { to: "a" })).toEqual({
      sent: "app:a",
    });
    started.length = 0;
    await app.start();
    expect(started).toEqual(["app:start"]);
  });

  it("reaches resource actions and endpoints", async () => {
    const { service, page } = host();
    page.use(notify());
    const app = track(
      Brick.App({
        services: [service],
        layer: mailer("res"),
        requestLogging: false,
        docs: false,
      }),
    );
    expect(await post(app, "/api/pages/page/mail")).toEqual({
      sent: "res:page",
    });
    expect(await post(app, "/api/pages/page/hook")).toEqual({
      sent: "res:endpoint",
    });
  });

  it("names event delivery in the warning when app.fetch serves an unstarted app with events", async () => {
    const database = Brick.Database("delivering", {
      tables: { outbox: Brick.outboxTable("sqlite") },
      sqlite: ":memory:",
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const service = Brick.Service("delivering", { database });
    service.listener({ name: "noop", on: "*", run: () => Effect.void });
    const app = track(
      Brick.App({
        services: [service],
        requestLogging: false,
      }),
    );
    await app.fetch("http://localhost/_health");
    expect(warn.mock.calls).toEqual([
      [
        "[Brick] app.fetch serves requests, but nothing started the app, so event delivery and schedules do not run. Call `await app.start()` and `await app.events.start()` before serving.",
      ],
    ]);
  });

  it("reaches the listeners and schedules a plugin adds to its host service", async () => {
    const database = Brick.Database("listened", {
      tables: {
        outbox: Brick.outboxTable("sqlite"),
        schedules: scheduleTable("sqlite"),
      },
      sqlite: ":memory:",
    });
    const migrate = Layer.effectDiscard(
      Effect.flatMap(database.Database, (db) =>
        Effect.andThen(db.run(OUTBOX_DDL), db.run(SCHEDULES_DDL)),
      ),
    ).pipe(Layer.provide(database.layer)) as Layer.Layer<never, any, never>;
    const service = Brick.Service("listened", { database });
    const seen: string[] = [];
    const listening = Brick.Plugin({
      name: "@acme/brick-listening",
      service: ({ service }) => {
        service.listener({
          name: "mailed",
          on: "*",
          run: function* () {
            seen.push((yield* Mailer).send("listener"));
          },
        });
        schedule(service, {
          name: "digest",
          every: "1h",
          run: function* ({ ctx }) {
            expect(ctx.db).toBeDefined();
            seen.push((yield* Mailer).send("schedule"));
          },
        });
      },
    });
    service.use(listening());
    const app = track(
      Brick.App({
        services: [service],
        layer: Layer.mergeAll(mailer("app"), migrate),
        events: { dispatch: { timer: false } },
        requestLogging: false,
        docs: false,
      }),
    );
    await app.runPromise(Brick.emitEvent("listened.ping", {}));
    await app.events!.drain();
    await app.events!.schedules!.drain();
    expect(seen).toEqual(["app:listener", "app:schedule"]);
  });

  it("fails a call when the app does not provide the service", async () => {
    const service = Brick.Service("unprovided");
    service.use(notify());
    const app = track(
      Brick.App({ services: [service], requestLogging: false, docs: false }),
    );
    spyOn(console, "error").mockImplementation(() => {});
    expect(
      (await postJson(app, "/api/unprovided/notify-send", { to: "a" })).status,
    ).toBe(500);
  });
});
