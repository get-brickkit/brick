import { describe, expect, it, spyOn } from "bun:test";
import { getTableName, sql } from "drizzle-orm";
import { getTableConfig as pgTableConfig } from "drizzle-orm/pg-core";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Layer, Schema } from "effect";
import {
  brick,
  defineDatabase,
  definePlugin,
  defineService,
  getHostHooks,
  satisfiesRange,
  type BrickApp,
  type PluginHookArgs,
} from "../src";
import { version } from "../package.json";
import { get, postJson, track } from "./helpers";

const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
  Effect.runPromise(effect as Effect.Effect<A, E>);

const pages = sqliteTable("dp_pages", { id: text("id").primaryKey() });
const sqlite = () => defineDatabase({ tables: { pages }, sqlite: ":memory:" });
function host(engine: "sqlite" | "postgres" = "sqlite") {
  // Postgres is only built here, never connected; typed as SQLite for brevity.
  const database =
    engine === "sqlite"
      ? sqlite()
      : (defineDatabase({
          tables: { pages },
          postgres: "postgres://unused",
        }) as unknown as ReturnType<typeof sqlite>);
  const service = defineService("pages", { database });
  const page = service.resource({ name: "page", table: pages, id: pages.id });
  return { database, service, page };
}

const withDefault = <S extends Schema.Top>(schema: S, value: S["Type"]) =>
  schema.pipe(Schema.withDecodingDefault(Effect.succeed(value)));

const notes = definePlugin({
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
    expect(satisfiesRange(version, range)).toBe(expected);
  });
});

describe("definePlugin manifest", () => {
  it("rejects an unsupported Brick version, naming both", () => {
    const old = definePlugin({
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
    const none = definePlugin({ name: "@acme/none", resource: () => ({}) });
    expect(() => (none as any)({ extra: 1 })).toThrow(
      "@acme/none takes no options",
    );
  });

  it("checks requires on the same host", () => {
    const base = definePlugin({ name: "@acme/base", resource: () => ({}) });
    const needsBase = definePlugin({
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
    expect(() => service.use(notes() as never)).toThrow(
      "@acme/brick-notes cannot be installed on a service; use resource.use()",
    );
    expect(() => brick({ services: [service], plugins: [notes()] })).toThrow(
      "@acme/brick-notes cannot be installed on the app; use resource.use()",
    );
    expect(() => definePlugin({ name: "@acme/empty" })).toThrow(
      'Plugin "@acme/empty" needs a resource, service or app part to install',
    );
  });

  it("lists its capabilities for the directory and lint", () => {
    const listed = definePlugin({
      name: "@acme/brick-mod",
      description: "A mod",
      brick: "^0.16.0",
      deps: { mailer: {} as { send(): void } },
      app: () => {},
    });
    expect(listed.info).toMatchObject({
      name: "@acme/brick-mod",
      description: "A mod",
      brick: "^0.16.0",
      deps: ["mailer"],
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
    const write = service.action({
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
        }),
    });
    const app = track(
      brick({ services: [service], layer: migrate, requestLogging: false }),
    );
    expect(await (await postJson(app, "/api/pages/write")).text()).toBe(
      "1700000000000",
    );
    void write;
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
    const failing = definePlugin({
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
    const bare = defineService("bare");
    const thing = bare.resource({ name: "thing", table: pages, id: pages.id });
    expect(() => thing.use(notes())).toThrow(
      '@acme/brick-notes owns tables, so service "bare" needs a database',
    );
  });
});

describe("plugin hooks", () => {
  it("stores a plugin's hooks on its host, running with the plugin's deps", async () => {
    const seen: string[] = [];
    const audit = definePlugin({
      name: "@acme/brick-audit",
      deps: { label: "" as string },
      resource: ({ hooks, deps }) => {
        hooks.afterCreate(({ row }) =>
          Effect.sync(() => void seen.push(`${deps.label}:${row.id}`)),
        );
        return {};
      },
    });
    const { page, service } = host();
    expect(getHostHooks(page)).toBeUndefined();
    page.use(audit({}, { deps: { label: "audit" } }));
    const [hook] = getHostHooks(page)!.afterCreate!;
    await run(
      hook!({
        ctx: {},
        tx: {},
        resource: page,
        row: { id: 1 },
      } as PluginHookArgs["afterCreate"]),
    );
    expect(seen).toEqual(["audit:1"]);
    expect(getHostHooks(service)).toBeUndefined();
  });
});

describe("app part and lifecycle", () => {
  it("starts in install order, stops in reverse, with middleware", async () => {
    const calls: string[] = [];
    const lifecycle = (name: string) =>
      definePlugin({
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
    const blocker = definePlugin({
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
      brick({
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

  it("refuses a plugin passed to brick() that a resource already installed", () => {
    const audit = definePlugin({
      name: "@acme/audit",
      app: () => {},
      resource: () => ({}),
    });
    const { service, page } = host();
    const instance = audit();
    page.use(instance);
    for (const again of [instance, audit()])
      expect(() =>
        brick({ services: [service], requestLogging: false, plugins: [again] }),
      ).toThrow(
        `Plugin @acme/audit is already installed with ${service.name}.${page.name}.use(), which runs its app part too; remove it from brick({ plugins })`,
      );
    const onApp = definePlugin({ name: "@acme/app", app: () => {} });
    expect(() => brick({ services: [], plugins: [onApp(), onApp()] })).toThrow(
      "Plugin @acme/app is installed on the app twice",
    );
    expect(() => brick({ services: [], plugins: [{} as never] })).toThrow(
      "brick({ plugins }) takes instances from definePlugin()",
    );
  });

  it("a failed start stops what started and rethrows", async () => {
    const calls: string[] = [];
    const ok = definePlugin({
      name: "@acme/ok",
      app: ({ on }) => {
        on("start", () => Effect.sync(() => void calls.push("start ok")));
        on("stop", () => Effect.sync(() => void calls.push("stop ok")));
      },
    });
    const broken = definePlugin({
      name: "@acme/broken",
      requires: ["@acme/ok"],
      app: ({ on }) => {
        on("start", () => Effect.fail(new Error("no connection")));
        on("stop", () => Effect.sync(() => void calls.push("stop broken")));
      },
    });
    expect(() => brick({ services: [], plugins: [broken(), ok()] })).toThrow(
      "@acme/broken requires @acme/ok, installed in brick({ plugins }) before it",
    );
    const app = track(
      brick({
        services: [],
        requestLogging: false,
        plugins: [ok(), broken()],
      }),
    );
    await expect(app.start()).rejects.toThrow("no connection");
    expect(calls).toEqual(["start ok", "stop ok"]);
  });

  it("listen refuses to serve when a plugin fails to start", async () => {
    const broken = definePlugin({
      name: "@acme/broken",
      app: ({ on }) =>
        on("start", () => Effect.fail(new Error("no connection"))),
    });
    const logged = spyOn(console, "error").mockImplementation(() => {});
    const app = brick({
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
    const slow = definePlugin({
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
    const app = brick({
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

  const brokenPlugin = (calls: string[] = []) =>
    definePlugin({
      name: "@acme/broken",
      app: ({ on }) => {
        on("start", () => Effect.fail(new Error("no connection")));
        on("stop", () => Effect.sync(() => void calls.push("stop")));
      },
    });

  it("serve rejects, and serves nothing, when a plugin fails to start", async () => {
    const app = brick({
      services: [],
      requestLogging: false,
      plugins: [brokenPlugin()()],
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
    const slow = definePlugin({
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
    const service = defineService("chat");
    service.socket({
      name: "live",
      input: {},
      output: {},
      allowMissingOrigin: true,
      handlers: {},
      authorize: () =>
        Effect.sync(() => {
          seenAtUpgrade = started;
          return true;
        }),
    });
    const app = track(
      brick({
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
    const app = brick({
      services: [],
      requestLogging: false,
      layer,
      plugins: [brokenPlugin()()],
    });
    try {
      app.listen(0);
      for (let wait = 0; wait < 100 && !logged.mock.calls.length; wait++)
        await Bun.sleep(5);
      await Bun.sleep(20);
      expect(released).toBe(true);
    } finally {
      logged.mockRestore();
      await app.stop();
    }
  });

  it("stops the plugins even when a socket dispose fails", async () => {
    const calls: string[] = [];
    const service = defineService("chat");
    service.socket({
      name: "live",
      input: {},
      output: {},
      allowMissingOrigin: true,
      handlers: {},
    });
    const plugin = definePlugin({
      name: "@acme/ok",
      app: ({ on }) => {
        on("start", () => Effect.void);
        on("stop", () => Effect.sync(() => void calls.push("stop")));
      },
    });
    const app = brick({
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
    const app = track(brick({ services: [], requestLogging: false }));
    const first = app.listen(0);
    app.listen(0);
    await app.stop();
    await expect(fetch(new URL("/_health", first.url))).rejects.toThrow();
  });
});

describe("plugin deps", () => {
  interface Mailer {
    send(to: string): string;
  }
  const mailer = (from: string): Mailer => ({ send: (to) => `${from}:${to}` });
  const post = async (
    app: Pick<BrickApp, "handle">,
    path: string,
    body: unknown = {},
  ) => (await postJson(app, path, body)).json();

  const seen: Record<string, unknown> = {};
  const notify = definePlugin({
    name: "@acme/brick-notify",
    deps: { mailer: {} as Mailer },
    service: ({ service, deps }) => {
      seen.service = deps.mailer;
      service.action({
        name: "notifySend",
        input: Schema.Struct({ to: Schema.String }),
        authorize: ({ ctx }) =>
          Effect.succeed(typeof ctx.deps.mailer.send === "function"),
        execute: ({ input, ctx }) =>
          Effect.succeed({
            sent: ctx.deps.mailer.send(input.to),
            keys: Object.keys(ctx.deps),
          }),
      });
      // A host action it calls with its ctx does not get the plugin's deps.
      service.action({
        name: "relay",
        execute: ({ ctx }) =>
          service.getAction("own")!.run(undefined, ctx as never),
      });
    },
    resource: ({ resource, routes, deps }) => {
      seen.resource = deps.mailer;
      routes.action({
        name: "mail",
        method: "POST",
        path: "/mail",
        execute: ({ ctx }) =>
          Effect.succeed({ sent: ctx.deps.mailer.send(resource.name) }),
      });
      routes.endpoint({
        name: "hook",
        path: "/hook",
        method: "POST",
        handler: ({ ctx }) =>
          Effect.succeed({ sent: ctx.deps.mailer.send("endpoint") }),
      });
      return {};
    },
    app: ({ deps, on }) => {
      seen.app = deps.mailer;
      on("start", (context) =>
        Effect.sync(() => void (seen.start = context.deps.mailer)),
      );
    },
  });

  it("gives the plugin's actions the deps passed at install, never the host's", async () => {
    const service = defineService("mail");
    service.action({
      name: "own",
      execute: ({ ctx }) =>
        Effect.succeed({
          deps: Object.keys((ctx as unknown as { deps: object }).deps),
        }),
    });
    const passed = mailer("plugin");
    service.use(notify({}, { deps: { mailer: passed } }));
    const app = track(
      brick({ services: [service], requestLogging: false, docs: false }),
    );
    expect(seen.service).toBe(passed);
    expect(await post(app, "/api/mail/notify-send", { to: "a" })).toEqual({
      sent: "plugin:a",
      keys: ["mailer"],
    });
    expect(await post(app, "/api/mail/own")).toEqual({ deps: [] });
    // A direct call too.
    expect(
      await run(service.getAction("notifySend")!.run({ to: "b" })),
    ).toEqual({ sent: "plugin:b", keys: ["mailer"] });
    expect(await run(service.getAction("relay")!.run())).toEqual({
      deps: [],
    });
    await app.start();
    expect(seen.app).toBe(passed);
    expect(seen.start).toBe(passed);
  });

  it("reaches resource actions, endpoints and the setup's deps", async () => {
    const { service, page } = host();
    const passed = mailer("res");
    page.use(notify({}, { deps: { mailer: passed } }));
    expect(seen.resource).toBe(passed);
    const app = track(
      brick({ services: [service], requestLogging: false, docs: false }),
    );
    expect(await post(app, "/api/pages/page/mail")).toEqual({
      sent: "res:page",
    });
    expect(await post(app, "/api/pages/page/hook")).toEqual({
      sent: "res:endpoint",
    });
  });

  it("gives a plugin without deps an empty ctx.deps", async () => {
    const plain = definePlugin({
      name: "@acme/plain",
      service: ({ service }) => {
        service.action({
          name: "plainKeys",
          execute: ({ ctx }) => Effect.succeed({ keys: Object.keys(ctx.deps) }),
        });
      },
    });
    const service = defineService("plainhost");
    service.use(plain());
    const app = track(
      brick({ services: [service], requestLogging: false, docs: false }),
    );
    expect(await post(app, "/api/plainhost/plain-keys")).toEqual({ keys: [] });
  });

  it("fails at install when a dep is missing, naming it and how to pass it", () => {
    expect(() => (notify as any)()).toThrow(
      "@acme/brick-notify needs deps.mailer; pass it when installing: notify(options, { deps: { mailer } })",
    );
    expect(() => (notify as any)({}, { deps: { mailer: undefined } })).toThrow(
      "needs deps.mailer",
    );
  });

  it("fails at install on deps the plugin does not declare", () => {
    expect(() =>
      (notify as any)({}, { deps: { mailer: mailer("x"), extra: 1, more: 2 } }),
    ).toThrow(
      "@acme/brick-notify does not declare deps.extra, deps.more; it takes mailer",
    );
    const none = definePlugin({ name: "@acme/none", app: () => {} });
    expect(() => (none as any)({}, { deps: { mailer: 1 } })).toThrow(
      "@acme/none does not declare deps.mailer; it takes no deps",
    );
    expect(notify.info.deps).toEqual(["mailer"]);
  });

  it("keeps a nested install's deps on its own actions, and the outer's on the rest", async () => {
    const inner = definePlugin({
      name: "@acme/inner",
      deps: { mailer: {} as Mailer },
      service: ({ service }) => {
        service.action({
          name: "innerSend",
          execute: ({ ctx }) =>
            Effect.succeed({ sent: ctx.deps.mailer.send("i") }),
        });
      },
    });
    const outer = definePlugin({
      name: "@acme/outer",
      deps: { mailer: {} as Mailer },
      service: ({ service }) => {
        service.use(inner({}, { deps: { mailer: mailer("inner") } }));
        service.action({
          name: "outerSend",
          execute: ({ ctx }) =>
            Effect.succeed({ sent: ctx.deps.mailer.send("o") }),
        });
      },
    });
    const service = defineService("nested_deps");
    service.use(outer({}, { deps: { mailer: mailer("outer") } }));
    expect(await run(service.getAction("innerSend")!.run())).toEqual({
      sent: "inner:i",
    });
    expect(await run(service.getAction("outerSend")!.run())).toEqual({
      sent: "outer:o",
    });
  });

  it("refuses one action object shared by two installs with different deps", () => {
    const shared = defineService("origin").action({
      name: "shared",
      execute: () => Effect.succeed(null),
    });
    const sharing = definePlugin({
      name: "@acme/sharing",
      deps: { mailer: {} as Mailer },
      service: ({ service }) => {
        service.action(shared);
      },
    });
    defineService("one").use(sharing({}, { deps: { mailer: mailer("a") } }));
    expect(() =>
      defineService("two").use(sharing({}, { deps: { mailer: mailer("b") } })),
    ).toThrow(
      '@acme/sharing: action "shared" is already bound to the deps of another install; create the action inside the setup so each install gets its own',
    );
  });
});
