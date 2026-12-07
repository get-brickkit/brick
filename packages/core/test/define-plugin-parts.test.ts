import { afterEach, describe, expect, it } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import {
  Sensitive,
  brick,
  defineDatabase,
  defineListener,
  definePlugin,
  defineSecret,
  defineService,
  emitEvent,
  generateOpenApiSpec,
  outboxTable,
  overrideSecret,
  resetSecrets,
} from "../src";
import { createEvents } from "../src/events/hub";
import { OUTBOX_DDL } from "./events-helpers";
import { get, track } from "./helpers";

afterEach(resetSecrets);

const pages = sqliteTable("dpp_pages", { id: text("id").primaryKey() });
function host() {
  const database = defineDatabase({
    tables: { pages, outbox: outboxTable("sqlite") },
    sqlite: ":memory:",
  });
  const service = defineService("pages", { database });
  const page = service.resource({ name: "page", table: pages, id: pages.id });
  return { database, service, page };
}

const notes = definePlugin({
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

    const spec = generateOpenApiSpec({ services: [service] });
    expect(spec["x-brick-events"]["pages.notes.added"]).toMatchObject({
      service: "pages",
      "x-brick-plugin": "@acme/brick-notes",
      payload: { type: "object" },
    });

    const app = track(
      brick({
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
    const database = defineDatabase({
      tables: { pages, outbox: outboxTable("sqlite") },
      sqlite: ":memory:",
    });
    const service = defineService("pages_events", { database });
    const api = service
      .resource({ name: "page", table: pages, id: pages.id })
      .use(notes());
    const events = createEvents(
      {
        listeners: [
          defineListener({ name: "all", on: ["*"], run: () => Effect.void }),
        ],
        dispatch: { timer: false },
      },
      [service],
    );
    const migrate = Layer.effectDiscard(
      Effect.flatMap(database.Database, (db: any) => db.run(OUTBOX_DDL)),
    ).pipe(Layer.provide(database.layer)) as Layer.Layer<never, any, never>;
    const runtime = ManagedRuntime.make(
      events.layer.pipe(
        Layer.provideMerge(Layer.merge(database.layer, migrate)),
      ),
    );
    try {
      const emit = (payload: unknown) =>
        runtime.runPromise(emitEvent(api.noteEvents.added, payload as never));
      await expect(emit({ id: 1 })).rejects.toThrow(
        'Event "pages_events.notes.added" payload does not match its schema',
      );
      await emit({ id: "n1" });
    } finally {
      await runtime.dispose();
    }
  });

  it("need an outbox on the host, refused at use()", () => {
    const service = defineService("pages_no_outbox", {
      database: defineDatabase({ tables: { pages }, sqlite: ":memory:" }),
    });
    const page = service.resource({ name: "page", table: pages, id: pages.id });
    expect(() => page.use(notes())).toThrow(
      '@acme/brick-notes emits events, so service "pages_no_outbox" needs outboxTable() in its database\'s tables',
    );
    expect(() => defineService("pages_no_db").use(notes())).toThrow(
      /service "pages_no_db" needs outboxTable\(\)/,
    );
    expect(Object.keys(service.events)).toEqual([]);
  });

  it("need the app's events, refused by brick()", () => {
    const { service, page } = host();
    page.use(notes());
    expect(() => brick({ services: [service], docs: false })).toThrow(
      '@acme/brick-notes emits events on service "pages", so the app needs events: brick({ events: { ... } })',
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
    const impostor = definePlugin({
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
    const failing = definePlugin({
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
      definePlugin({ ...base, events: { "a.b": Schema.Struct({}) } }),
    ).toThrow('Event "a.b" of plugin "@acme/brick-bad" must be a plain name');
    expect(() =>
      definePlugin({ ...base, events: { ok: {} as never } }),
    ).toThrow("needs a payload schema");
    expect(() =>
      definePlugin({
        ...base,
        events: { leak: Schema.Struct({ token: Sensitive(Schema.String) }) },
      }),
    ).toThrow("marks '/token' Sensitive");
  });

  it("cannot be part of an app plugin", () => {
    const withEvents = definePlugin({
      name: "@acme/brick-evented",
      events: { x: Schema.Struct({}) },
      app: () => {},
    });
    expect(() =>
      brick({ services: [], docs: false, plugins: [withEvents()] }),
    ).toThrow("@acme/brick-evented cannot be installed on the app");
  });
});

describe("plugin secrets", () => {
  it("are listed in info, and passed to the setup and the lifecycle", async () => {
    const key = defineSecret("ACME_MOD_KEY", { default: "dev" });
    const seen: unknown[] = [];
    const plugin = definePlugin({
      name: "@acme/brick-mod",
      secrets: { key },
      resource: ({ secrets }) => {
        seen.push(secrets.key.require());
        return {};
      },
      app: ({ secrets, on }) => {
        on("start", ({ secrets: started }) =>
          Effect.sync(() => void seen.push(started.key.require())),
        );
        seen.push(secrets.key === key);
      },
    });
    expect(plugin.info).toMatchObject({
      name: "@acme/brick-mod",
      secrets: ["ACME_MOD_KEY"],
      capabilities: ["resource", "app"],
    });
    const { service, page } = host();
    overrideSecret("ACME_MOD_KEY", "prod");
    page.use(plugin());
    const app = track(brick({ services: [service], docs: false }));
    expect(seen).toEqual(["prod", true]);
    await app.start();
    expect(seen).toEqual(["prod", true, "prod"]);
  });
});

describe("plugin dashboard", () => {
  it("is listed as a capability, and resolved next to the plugin's file", () => {
    const plugin = definePlugin({
      name: "@acme/dash",
      dashboard: "./fixtures/dashboard.js",
      app: () => {},
    });
    expect(plugin.info.capabilities).toEqual(["app", "dashboard"]);
    const app = track(
      brick({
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
    const absolute = definePlugin({
      name: "@acme/abs",
      dashboard: "/srv/dash.js",
      app: () => {},
    });
    const url = definePlugin({
      name: "@acme/url",
      dashboard: "file:///srv/other.js",
      app: () => {},
    });
    const app = track(
      brick({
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
    const plain = definePlugin({ name: "@acme/plain", app: () => {} });
    const app = track(brick({ services: [], docs: false, plugins: [plain()] }));
    expect(app.definition.plugins?.[0]).not.toHaveProperty("dashboard");
  });
});
