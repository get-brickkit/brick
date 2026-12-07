import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import {
  Activity,
  ProcessRole,
  Workflow,
  type WorkflowEngine,
  background,
  brick,
  defineDatabase,
  defineListener,
  defineService,
  emitEvent,
  outboxTable,
  workflowEngine,
  type EventDelivery,
  type Role,
} from "../src";
import { OUTBOX_DDL, sync } from "./events-helpers";
import { track } from "./helpers";

const items = sqliteTable("items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  label: text("label").notNull(),
});
const outbox = outboxTable("sqlite");

const waitFor = async (condition: () => boolean) => {
  for (let i = 0; i < 200 && !condition(); i++) await Bun.sleep(10);
  if (!condition()) throw new Error("Timed out");
};

afterEach(() => {
  delete process.env.BRICK_ROLE;
});

const dir = mkdtempSync(join(tmpdir(), "brick-roles-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
const newFile = () => join(dir, `db-${++files}.sqlite`);

let serial = 0;
/** An app that records `mail.*` events, delivers them to a listener on a fast timer, and has a background counter. */
function setup(role?: Role) {
  const heard: EventDelivery[] = [];
  const background_ = { runs: 0 };
  const database = defineDatabase({
    tables: { items, outbox },
    sqlite: ":memory:",
  });
  const service = defineService(`roles_${++serial}`, { database });
  const app = track(
    brick({
      services: [service],
      ...(role ? { role } : {}),
      layer: Layer.mergeAll(
        Layer.effectDiscard(
          Effect.flatMap(database.Database, (db: any) =>
            Effect.andThen(
              db.run(
                sql`create table if not exists items (id integer primary key autoincrement, label text not null)`,
              ),
              db.run(OUTBOX_DDL),
            ),
          ),
        ).pipe(Layer.provide(database.layer)),
        background(
          "count",
          Effect.sync(() => void background_.runs++),
          { every: 10 },
        ),
      ) as Layer.Layer<never, any, never>,
      events: {
        listeners: [
          defineListener({
            name: "heard",
            on: "mail.*",
            run: (delivery) => sync(() => heard.push(delivery)),
          }),
        ],
        dispatch: { intervalMs: 10 },
      },
      requestLogging: false,
      docs: false,
    }),
  );
  const emit = () =>
    app.runPromise(emitEvent("mail.queued", { to: "a@x.test" }));
  return { app, heard, background: background_, emit };
}

describe("the role of a process", () => {
  it("is all unless told otherwise", () => {
    expect(brick({ services: [] }).role).toBe("all");
    expect(brick({ services: [], role: "worker" }).role).toBe("worker");
  });

  it("takes BRICK_ROLE over the option", () => {
    process.env.BRICK_ROLE = "api";
    expect(brick({ services: [], role: "worker" }).role).toBe("api");
  });

  it("refuses a role it does not know, naming where it came from", () => {
    expect(() => brick({ services: [], role: "web" as Role })).toThrow(
      "the role must be one of api, worker, all (got 'web')",
    );
    process.env.BRICK_ROLE = "web";
    expect(() => brick({ services: [] })).toThrow("from BRICK_ROLE");
  });
});

describe("what runs in each role", () => {
  it("all runs the background work and delivers events, and serves", async () => {
    const { app, heard, background, emit } = setup("all");
    await app.serve({ port: 0 });
    await emit();
    await waitFor(() => heard.length === 1 && background.runs >= 2);
    const response = await fetch(`${app.server!.url}_health`);
    expect(response.status).toBe(200);
  });

  it("api serves, records events and delivers none, and runs no background work", async () => {
    const { app, heard, background, emit } = setup("api");
    expect(app.events!.describe().dispatch).toBe(false);
    await app.serve({ port: 0 });
    await emit();
    await Bun.sleep(150);
    expect(heard).toHaveLength(0);
    expect(background.runs).toBe(0);
    expect((await app.events!.counts()).pending).toBe(1);
    const response = await fetch(`${app.server!.url}_health`);
    expect(response.status).toBe(200);
  });

  it("worker delivers events and runs the background work, and serves no HTTP", async () => {
    const worker = setup("worker");
    await worker.app.serve({ port: 0 });
    expect(worker.app.server).toBeUndefined();
    await worker.emit();
    await waitFor(
      () => worker.heard.length === 1 && worker.background.runs >= 2,
    );
    expect(() => worker.app.listen(0)).toThrow("serves no HTTP");
  });

  it("api leaves the events it recorded for a worker on the same database", async () => {
    {
      const file = newFile();
      const make = (role: Role) => {
        const heard: EventDelivery[] = [];
        const database = defineDatabase({ tables: { outbox }, sqlite: file });
        const service = defineService(`roles_shared_${++serial}`, { database });
        const app = track(
          brick({
            services: [service],
            role,
            layer: Layer.effectDiscard(
              Effect.flatMap(database.Database, (db: any) =>
                db.run(OUTBOX_DDL),
              ),
            ).pipe(Layer.provide(database.layer)) as Layer.Layer<
              never,
              any,
              never
            >,
            events: {
              listeners: [
                defineListener({
                  name: "heard",
                  on: "mail.*",
                  run: (delivery) => sync(() => heard.push(delivery)),
                }),
              ],
              dispatch: { intervalMs: 10 },
            },
            requestLogging: false,
            docs: false,
          }),
        );
        return { app, heard };
      };
      const api = make("api");
      await api.app.serve({ port: 0 });
      await api.app.runPromise(emitEvent("mail.queued", { to: "a@x.test" }));
      await Bun.sleep(100);
      expect(api.heard).toHaveLength(0);
      const worker = make("worker");
      await worker.app.serve({ port: 0 });
      await waitFor(() => worker.heard.length === 1);
      expect(api.heard).toHaveLength(0);
    }
  });
});

describe("the workflow engine in an api process", () => {
  it("does not take runs nobody holds, and a worker does", async () => {
    const file = newFile();
    const database = () => defineDatabase({ tables: {}, sqlite: file });
    const order = Workflow.make("RoleOrder", {
      payload: { id: Schema.String },
      success: Schema.String,
      idempotencyKey: ({ id }) => id,
    });
    let ran = 0;
    let open = false;
    const handler = () =>
      Activity.make({
        name: "wait",
        execute: Effect.suspend(() => {
          ran++;
          return open ? Effect.void : Effect.never;
        }),
      }).pipe(Effect.as("ok"));
    const process_ = (role: Role) => {
      // The role reaches the engine as the app's infrastructure does.
      const engine = Layer.provide(
        workflowEngine(database(), { leaseMs: 600_000, retention: false }),
        Layer.succeed(ProcessRole)(role),
      ) as Layer.Layer<WorkflowEngine.WorkflowEngine, any>;
      return ManagedRuntime.make(
        Layer.mergeAll(
          engine,
          Layer.provide(order.toLayer(handler as any), engine) as Layer.Layer<
            never,
            any
          >,
        ),
      );
    };

    const first = process_("all");
    await first.runPromise(order.execute({ id: "r1" }, { discard: true }));
    await waitFor(() => ran === 1);
    // Stopping hands the run back, as a crash would once its lease ran out.
    await first.dispose();

    open = true;
    const api = process_("api");
    await api.runPromise(Effect.void);
    await Bun.sleep(200);
    expect(ran).toBe(1);
    await api.dispose();

    const worker = process_("worker");
    await worker.runPromise(Effect.void);
    await waitFor(() => ran === 2);
    await worker.dispose();
  });
});
