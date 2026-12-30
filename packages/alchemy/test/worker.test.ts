import { describe, expect, it, spyOn } from "bun:test";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Brick from "@brickkit/core";
import { withOptions } from "@brickkit/core/host";
import { Effect, Schema } from "effect";
import { Worker } from "../src/cloudflare";
import { checkCache, inSocketsObject } from "../src/cloudflare/worker";
import { schedule, scheduleTable } from "@brickkit/schedules";

let names = 0;
const deploy = (
  define: (service: Brick.Service<string, any, any>) => void,
  more: object = {},
  options: object = {},
) => {
  const service = Brick.Service(`worker_${++names}`, options);
  define(service as never);
  const app = Brick.App({ services: [service] });
  return () => Worker("Test", { main: import.meta.url, app, ...more });
};

describe("a Worker refuses at deploy", () => {
  it("a schedule that no Cron Trigger can fire, by name", () => {
    const database = Brick.Database("schedules", {
      engine: "postgres",
      tables: { schedules: scheduleTable("postgres") },
    });
    expect(
      deploy(
        (service) =>
          schedule(service, {
            name: "too-often",
            every: "10s",
            run: () => Effect.void,
          }),
        {},
        { database },
      ),
    ).toThrow("the schedule 'too-often' cannot be a Cloudflare Cron Trigger");
  });

  it("a database with a connection of its own, by name", () => {
    const database = Brick.Database("local", {
      sqlite: ":memory:",
      tables: {},
    });
    expect(deploy(() => {}, {}, { database })).toThrow('the database "local"');
  });

  it("a recoverAfter that a queue cannot wait", () => {
    for (const recoverAfter of ["0 seconds", "13 hours"])
      expect(deploy(() => {}, { recoverAfter })).toThrow("recoverAfter");
    expect(deploy(() => {}, { recoverAfter: "12 hours" })).not.toThrow();
  });

  it("a Hyperdrive connection that caches reads, by name", () => {
    const origin = {} as never;
    for (const props of [{ origin }, { origin, caching: { maxAge: 5 } }])
      expect(() => checkCache("shop", props)).toThrow(
        'the database "shop" caches reads',
      );
    checkCache("shop", { origin, caching: { disabled: true } });
    // One that another stack or the dashboard made says nothing about its cache.
    for (const { Props } of [
      Cloudflare.Hyperdrive.Connection.lookup({ name: "shared" }),
      Effect.runSync(Cloudflare.Hyperdrive.Connection.ref("ShopDb")),
    ])
      checkCache("shop", Props);
  });
});

describe("the app in the object of its sockets", () => {
  /** An app with a plugin that has events, an outbox table that is not migrated, and nothing that listens. */
  const quiet = (role?: Brick.Role) => {
    const notes = Brick.Plugin({
      name: "@acme/brick-notes",
      events: { added: Schema.Struct({ id: Schema.String }) },
      service: ({ events }) => ({ events }),
    });
    const service = Brick.Service(`worker_${++names}`, {
      database: Brick.Database("quiet", {
        sqlite: ":memory:",
        tables: { outbox: Brick.outboxTable("sqlite") },
      }),
    });
    const { events } = service.use(notes());
    const app = Brick.App({ services: [service], ...(role && { role }) });
    const start = () =>
      withOptions(app, (options) => ({
        ...options,
        ...inSocketsObject(app, Brick.localBroker()),
      }));
    return { start, emit: Brick.emitEvent(events.added, { id: "1" }) };
  };

  it("starts and emits as in the Worker when nothing listens, and delivers nothing", async () => {
    const { start, emit } = quiet();
    const app = start();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await app.start();
      await app.events!.start();
      await app.runPromise(emit);
      expect(app.role).toBe("api");
      expect(app.events!.describe().dispatch).toBe(false);
      // The Worker runs the same app, so the dropped event is no loss.
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      await app.stop();
    }
  });

  it("changes no events of an app that has them", () => {
    const service = Brick.Service(`worker_${++names}`);
    service.listener({ name: "l", on: "*", run: () => Effect.void });
    const app = Brick.App({ services: [service] });
    expect(inSocketsObject(app, Brick.localBroker())).not.toHaveProperty(
      "events",
    );
  });

  it("does not hide that an app with the role api has no listener", () => {
    expect(() => quiet("api")).toThrow("Load the listeners");
  });
});
