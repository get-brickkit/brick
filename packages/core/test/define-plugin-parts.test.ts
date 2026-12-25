import { describe, expect, it } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  Config,
  ConfigProvider,
  Effect,
  Layer,
  ManagedRuntime,
  Redacted,
  Schema,
} from "effect";
import * as Brick from "../src";
import { createEvents } from "../src/events/hub";
import { makeListener } from "../src/events/listener";
import { OUTBOX_DDL } from "./events-helpers";
import { get, track } from "./helpers";

const pages = sqliteTable("dpp_pages", { id: text("id").primaryKey() });
function host() {
  const database = Brick.Database("pages", {
    tables: { pages, outbox: Brick.outboxTable("sqlite") },
    sqlite: ":memory:",
  });
  const service = Brick.Service("pages", { database });
  const page = service.resource({ name: "page", table: pages, id: pages.id });
  return { database, service, page };
}

const notes = Brick.Plugin({
  name: "@acme/brick-notes",
  events: { added: Schema.Struct({ id: Schema.String }) },
  resource: ({ events }) => ({ noteEvents: events }),
  service: ({ events }) => ({ noteEvents: events }),
});

describe("plugin events", () => {
  it("join the host catalog under the plugin name", async () => {
    const { service, page } = host();
    const api = page.use(notes());
    expect(api.noteEvents.added.name).toBe("pages.notes.added");
    expect(api.noteEvents.added.plugin).toBe("@acme/brick-notes");
    expect(Object.keys(service.events)).toEqual(["notes.added"]);
    // They are declared, but the service has no catalog of its own to enforce.
    expect(service.hasCatalog).toBe(false);

    const spec = Brick.generateOpenApiSpec({ services: [service] });
    expect(spec["x-brick-events"]["pages.notes.added"]).toMatchObject({
      service: "pages",
      "x-brick-plugin": "@acme/brick-notes",
      payload: { type: "object" },
    });

    const app = track(
      Brick.App({
        services: [service],
        docs: false,
        events: { dispatch: { timer: false } },
      }),
    );
    const architecture = await (await get(app, "/_brick/services")).json();
    expect(architecture.services[0].events).toEqual([
      {
        name: "pages.notes.added",
        schema: expect.any(Object),
        plugin: "@acme/brick-notes",
      },
    ]);
  });

  it("are checked against the plugin's schema like any catalog event", async () => {
    const database = Brick.Database("pages_events", {
      tables: { pages, outbox: Brick.outboxTable("sqlite") },
      sqlite: ":memory:",
    });
    const service = Brick.Service("pages_events", { database });
    const api = service
      .resource({ name: "page", table: pages, id: pages.id })
      .use(notes());
    const events = createEvents(
      {
        listeners: [
          makeListener({ name: "all", on: ["*"], run: () => Effect.void }),
        ],
        dispatch: { timer: false },
      },
      [service],
    );
    const migrate = Layer.effectDiscard(
      Effect.flatMap(database.Database, (db) => db.run(OUTBOX_DDL)),
    ).pipe(Layer.provide(database.layer)) as Layer.Layer<never, any, never>;
    const runtime = ManagedRuntime.make(
      events.layer.pipe(
        Layer.provideMerge(Layer.merge(database.layer, migrate)),
      ),
    );
    try {
      const emit = (payload: unknown) =>
        runtime.runPromise(
          Brick.emitEvent(api.noteEvents.added, payload as never),
        );
      await expect(emit({ id: 1 })).rejects.toThrow(
        'Event "pages_events.notes.added" payload does not match its schema',
      );
      await emit({ id: "n1" });
    } finally {
      await runtime.dispose();
    }
  });

  it("need an outbox on the host, refused at use()", () => {
    const service = Brick.Service("pages_no_outbox", {
      database: Brick.Database("pages_no_outbox", {
        tables: { pages },
        sqlite: ":memory:",
      }),
    });
    const page = service.resource({ name: "page", table: pages, id: pages.id });
    expect(() => page.use(notes())).toThrow(
      '@acme/brick-notes emits events, so service "pages_no_outbox" needs outboxTable() in its database\'s tables',
    );
    expect(() => Brick.Service("pages_no_db").use(notes())).toThrow(
      /service "pages_no_db" needs outboxTable\(\)/,
    );
    expect(Object.keys(service.events)).toEqual([]);
  });

  it("need no listener in the app: it records nothing then", async () => {
    const { service, page } = host();
    const { noteEvents } = page.use(notes());
    const app = track(Brick.App({ services: [service], docs: false }));
    await app.runPromise(Brick.emitEvent(noteEvents.added, { id: "n1" }));
    await expect(
      app.runPromise(Brick.emitEvent(noteEvents.added, { id: 1 } as never)),
    ).rejects.toThrow("payload does not match its schema");
  });

  it("are refused by Brick.App() with the role api and no listener", () => {
    const { service, page } = host();
    page.use(notes());
    expect(() =>
      Brick.App({ services: [service], docs: false, role: "api" }),
    ).toThrow(
      /@acme\/brick-notes emits events on service "pages", but .*role 'api'/,
    );
  });

  it("are shared by the same plugin on two resources of a service", () => {
    const { service, page } = host();
    const second = service.resource({
      name: "second",
      table: sqliteTable("dpp_second", { id: text("id").primaryKey() }),
    });
    const first = page.use(notes());
    const other = second.use(notes());
    expect(other.noteEvents.added).toBe(first.noteEvents.added);
    expect(Object.keys(service.events)).toEqual(["notes.added"]);
  });

  it("refuse another plugin's event of the same name", () => {
    const { page } = host();
    page.use(notes());
    const impostor = Brick.Plugin({
      name: "@other/notes",
      events: { added: Schema.Struct({}) },
      resource: () => ({}),
    });
    // `@other/notes` and `@acme/brick-notes` both read as `notes`.
    expect(() => page.use(impostor())).toThrow(
      '@other/notes event "notes.added" is already in the catalog of service "pages"',
    );
  });

  it("leave nothing behind when the install fails", () => {
    const { service, page } = host();
    const failing = Brick.Plugin({
      name: "@acme/brick-fails",
      events: { gone: Schema.Struct({}) },
      resource: () => {
        throw new Error("setup failed");
      },
    });
    expect(() => page.use(failing())).toThrow("setup failed");
    expect(Object.keys(service.events)).toEqual([]);
  });

  it("are refused when the name is not plain, the schema is missing, or a field is Sensitive", () => {
    const base = { name: "@acme/brick-bad", resource: () => ({}) };
    expect(() =>
      Brick.Plugin({ ...base, events: { "a.b": Schema.Struct({}) } }),
    ).toThrow('Event "a.b" of plugin "@acme/brick-bad" must be a plain name');
    expect(() =>
      Brick.Plugin({ ...base, events: { ok: {} as never } }),
    ).toThrow("needs a payload schema");
    expect(() =>
      Brick.Plugin({
        ...base,
        events: {
          leak: Schema.Struct({ token: Brick.Sensitive(Schema.String) }),
        },
      }),
    ).toThrow("marks '/token' Sensitive");
  });

  it("cannot be part of an app plugin", () => {
    const withEvents = Brick.Plugin({
      name: "@acme/brick-evented",
      events: { x: Schema.Struct({}) },
      app: () => {},
    });
    expect(() =>
      Brick.App({ services: [], docs: false, plugins: [withEvents()] }),
    ).toThrow("@acme/brick-evented cannot be installed on the app");
  });
});

describe("plugin config", () => {
  const manifest = {
    name: "@acme/brick-mod",
    config: {
      key: Config.Redacted("ACME_MOD_KEY"),
      region: Config.String("ACME_REGION").pipe(Config.withDefault("eu")),
    },
  };
  const provided = ConfigProvider.layer(
    ConfigProvider.fromEnvRecord({ ACME_MOD_KEY: "prod" }),
  );

  it("is named in info, and read from the running app in the setup's handlers and the lifecycle", async () => {
    const seen: unknown[] = [];
    const plugin = Brick.Plugin({
      ...manifest,
      resource: ({ config, routes }) => ({
        region: routes.action({
          name: "region",
          method: "GET",
          path: "/region",
          output: Schema.String,
          execute: function* () {
            return `${yield* config.region}:${Redacted.value(yield* config.key)}`;
          },
        }),
      }),
      app: ({ on }) => {
        on("start", function* ({ config }) {
          seen.push(Redacted.value(yield* config.key));
        });
      },
    });
    expect(plugin.info).toMatchObject({
      name: "@acme/brick-mod",
      config: ["ACME_MOD_KEY", "ACME_REGION"],
      capabilities: ["resource", "app"],
    });
    const { service, page } = host();
    page.use(plugin());
    const app = track(
      Brick.App({ services: [service], docs: false, layer: provided }),
    );
    await app.start();
    expect(seen).toEqual(["prod"]);
    const response = await get(app, "/api/pages/page/region");
    expect(await response.text()).toBe("eu:prod");
  });

  it("is checked when the app starts, and `secrets` is refused", async () => {
    const plugin = Brick.Plugin({ ...manifest, app: () => {} });
    const app = track(
      Brick.App({ services: [], docs: false, plugins: [plugin()] }),
    );
    await expect(app.start()).rejects.toThrow(
      "Missing required config: ACME_MOD_KEY.",
    );
    expect(() =>
      Brick.Plugin({ name: "@acme/old", secrets: {}, app: () => {} } as never),
    ).toThrow("lists Effect Config values in `config`");
  });
});

describe("plugin dashboard", () => {
  it("is listed as a capability, and resolved next to the plugin's file", () => {
    const plugin = Brick.Plugin({
      name: "@acme/dash",
      dashboard: "./fixtures/dashboard.js",
      app: () => {},
    });
    expect(plugin.info.capabilities).toEqual(["app", "dashboard"]);
    const app = track(
      Brick.App({
        services: [],
        requestLogging: false,
        docs: false,
        plugins: [plugin()],
      }),
    );
    expect(app.definition.plugins?.[0]?.dashboard).toBe(
      `${import.meta.dir}/fixtures/dashboard.js`,
    );
  });

  it("takes an absolute path or a file URL as it is, and shows up for every installation", () => {
    const absolute = Brick.Plugin({
      name: "@acme/abs",
      dashboard: "/srv/dash.js",
      app: () => {},
    });
    const url = Brick.Plugin({
      name: "@acme/url",
      dashboard: "file:///srv/other.js",
      app: () => {},
    });
    const app = track(
      Brick.App({
        services: [],
        docs: false,
        plugins: [absolute(), url()],
      }),
    );
    expect(app.definition.plugins?.map((item) => item.dashboard)).toEqual([
      "/srv/dash.js",
      "/srv/other.js",
    ]);
  });

  it("is absent for a plugin without one", () => {
    const plain = Brick.Plugin({ name: "@acme/plain", app: () => {} });
    const app = track(
      Brick.App({ services: [], docs: false, plugins: [plain()] }),
    );
    expect(app.definition.plugins?.[0]).not.toHaveProperty("dashboard");
  });
});
