import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Layer, ManagedRuntime, Option, Schema } from "effect";
import * as Brick from "../src";
import { OUTBOX_DDL, sync, waitFor } from "./events-helpers";
import { postJson, track } from "./helpers";

const items = sqliteTable("items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  label: text("label").notNull(),
});
const outbox = Brick.outboxTable("sqlite");

afterEach(() => {
  delete process.env.BRICK_ROLE;
});

const dir = mkdtempSync(join(tmpdir(), "brick-roles-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
const newFile = () => join(dir, `db-${++files}.sqlite`);

let serial = 0;
/** An app that records `mail.*` events, delivers them to a listener on a fast timer, and has a background counter. */
function setup(role?: Brick.Role, sqlite = ":memory:") {
  const heard: Brick.EventDelivery[] = [];
  const background_ = { runs: 0 };
  const database = Brick.Database("main", {
    tables: { items, outbox },
    sqlite,
  });
  const service = Brick.Service(`roles_${++serial}`, { database });
  service.listener({
    name: "heard",
    on: "mail.*",
    run: (delivery) => sync(() => heard.push(delivery)),
  });
  const app = track(
    Brick.App({
      services: [service],
      ...(role ? { role } : {}),
      layer: Layer.mergeAll(
        Layer.effectDiscard(
          Effect.flatMap(database.Database, (db) =>
            Effect.andThen(
              db.run(
                sql`create table if not exists items (id integer primary key autoincrement, label text not null)`,
              ),
              db.run(OUTBOX_DDL),
            ),
          ),
        ).pipe(Layer.provide(database.layer)),
        Brick.background(
          "count",
          Effect.sync(() => void background_.runs++),
          { every: 10 },
        ),
      ) as Layer.Layer<never, any, never>,
      events: {
        dispatch: { intervalMs: 10 },
      },
      requestLogging: false,
      docs: false,
    }),
  );
  const emit = () =>
    app.runPromise(Brick.emitEvent("mail.queued", { to: "a@x.test" }));
  return { app, heard, background: background_, emit };
}

describe("the role of a process", () => {
  it("is all unless told otherwise", () => {
    expect(Brick.App({ services: [] }).role).toBe("all");
    expect(Brick.App({ services: [], role: "worker" }).role).toBe("worker");
  });

  it("takes BRICK_ROLE over the option", () => {
    process.env.BRICK_ROLE = "api";
    expect(Brick.App({ services: [], role: "worker" }).role).toBe("api");
  });

  it("refuses a role it does not know, naming where it came from", () => {
    expect(() =>
      Brick.App({ services: [], role: "web" as Brick.Role }),
    ).toThrow("the role must be one of api, worker, all (got 'web')");
    process.env.BRICK_ROLE = "web";
    expect(() => Brick.App({ services: [] })).toThrow("from BRICK_ROLE");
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

  it("listen() delivers the events already pending at boot, as serve() does", async () => {
    const file = newFile();
    const api = setup("api", file);
    await api.app.start();
    await api.emit();
    // An emit starts delivery itself, so only a boot with pending events shows what listen() starts.
    const all = setup("all", file);
    all.app.listen(0);
    await waitFor(() => all.heard.length === 1);
    expect(api.heard).toHaveLength(0);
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

  it("worker's start() does the worker's job: it delivers events and runs the background work", async () => {
    const { app, heard, background, emit } = setup("worker");
    await app.start();
    await emit();
    await waitFor(() => heard.length === 1 && background.runs >= 2);
  });

  it("serve() fails when delivery fails to start, and does not hide it", async () => {
    for (const role of ["worker", "all"] as const) {
      const { app } = setup(role);
      spyOn(app.events!, "start").mockRejectedValue(new Error("no dispatcher"));
      await expect(app.serve({ port: 0 })).rejects.toThrow("no dispatcher");
    }
  });

  it("a stop while a failed start stops the app shares that stop", async () => {
    const { app } = setup("all");
    spyOn(app.events!, "start").mockRejectedValue(new Error("no dispatcher"));
    const log = spyOn(console, "error").mockImplementation(() => {});
    await expect(app.serve({ port: 0 })).rejects.toThrow("no dispatcher");
    // The failed start stops the app in the background; this stop meets it.
    await Promise.all([app.stop(), app.stop()]);
    await Bun.sleep(0);
    expect(
      log.mock.calls.filter((call) =>
        String(call[0]).includes("Stopping after a failed start failed"),
      ),
    ).toEqual([]);
  });

  it("api without a listener fails an emit and rolls the write back, as another process may have one", async () => {
    const failures: unknown[] = [];
    const name = `roles${++serial}`;
    const database = Brick.Database(name, {
      tables: { items, outbox },
      sqlite: ":memory:",
    });
    const service = Brick.Service(name, {
      database,
      events: { added: Schema.Struct({ id: Schema.Int }) },
    });
    service.action({
      name: "add",
      public: true,
      output: Schema.Struct({}),
      execute: ({ ctx }) =>
        Brick.runInTransaction(ctx.db, (tx) =>
          Effect.gen(function* () {
            yield* tx.insert(items).values({ label: "a" });
            yield* Brick.emitEvent(service.events.added, { id: 1 });
            return {};
          }),
        ),
    });
    service.resource({ name: "item", table: items }).command("rename", {
      access: "public",
      input: Schema.Struct({}),
      decide: () => ({ emit: { added: { id: 1 } } }),
    });
    const app = track(
      Brick.App({
        services: [service],
        role: "api",
        onError: ({ error }) => sync(() => failures.push(error)),
        docs: false,
        requestLogging: false,
      }),
    );
    const db = await app.runPromise(database.Database);
    await app.runPromise(
      db.run(
        sql`create table items (id integer primary key autoincrement, label text not null)`,
      ),
    );
    const post = async (path: string) => {
      const response = await postJson(app, `/api/${name}/${path}`);
      expect(response.status).toBe(500);
      expect(String(failures.pop())).toContain(
        "Load the listeners in every process that emits, or do not use the role 'api'",
      );
    };
    await post("add");
    expect(await app.runPromise(db.select().from(items))).toEqual([]);

    await app.runPromise(db.insert(items).values({ label: "b" }));
    await post("item/1/rename");
  });

  it("api leaves the events it recorded for a worker on the same database", async () => {
    const file = newFile();
    const api = setup("api", file);
    await api.app.serve({ port: 0 });
    await api.emit();
    await Bun.sleep(100);
    expect(api.heard).toHaveLength(0);
    const worker = setup("worker", file);
    await worker.app.serve({ port: 0 });
    await waitFor(() => worker.heard.length === 1);
    expect(api.heard).toHaveLength(0);
  });
});

describe("the workflow engine in an api process", () => {
  const engineProcess = (
    role: Brick.Role,
    file: string,
    workflow: Layer.Layer<never, any, Brick.WorkflowEngine.WorkflowEngine>,
    leaseMs: number,
  ) => {
    // The role reaches the engine as the app's infrastructure does.
    const engine = Layer.provide(
      Brick.workflowEngine(
        Brick.Database("engine", { tables: {}, sqlite: file }),
        { leaseMs, retention: false },
      ),
      Layer.succeed(Brick.ProcessRole)(role),
    ) as Layer.Layer<Brick.WorkflowEngine.WorkflowEngine, any>;
    return ManagedRuntime.make(
      Layer.mergeAll(engine, Layer.provide(workflow, engine)),
    );
  };

  it("does not take runs nobody holds, and a worker does", async () => {
    const file = newFile();
    const order = Brick.Workflow.make("RoleOrder", {
      payload: { id: Schema.String },
      success: Schema.String,
      idempotencyKey: ({ id }) => id,
    });
    let ran = 0;
    let open = false;
    const handler = () =>
      Brick.Activity.make({
        name: "wait",
        execute: Effect.suspend(() => {
          ran++;
          return open ? Effect.void : Effect.never;
        }),
      }).pipe(Effect.as("ok"));
    const process_ = (role: Brick.Role) =>
      engineProcess(role, file, order.toLayer(handler), 600_000);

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

  // The run is started in one process and its DurableDeferred is completed in another: the process that holds the run has to wake it.
  const wakes = (starter: Brick.Role, approver: Brick.Role) => async () => {
    const file = newFile();
    const order = Brick.Workflow.make(`RoleApproval${starter}${approver}`, {
      payload: { id: Schema.String },
      success: Schema.String,
      idempotencyKey: ({ id }) => id,
    });
    const Approval = Brick.DurableDeferred.make("Approval", {
      success: Schema.String,
    });
    const handler = () => Brick.DurableDeferred.await(Approval);
    const process_ = (role: Brick.Role) =>
      engineProcess(role, file, order.toLayer(handler), 300);
    const a = process_(starter);
    const b = process_(approver);
    try {
      const executionId = await a.runPromise(
        order.execute({ id: "p1" }, { discard: true }),
      );
      await Bun.sleep(200);
      await b.runPromise(
        Brick.DurableDeferred.succeed(Approval, {
          token: Brick.DurableDeferred.tokenFromExecutionId(Approval, {
            workflow: order,
            executionId,
          }),
          value: "approved",
        }),
      );
      let done = false;
      for (let i = 0; i < 30 && !done; i++) {
        await Bun.sleep(100);
        const polled = await b.runPromise(order.poll(executionId));
        done = Option.isSome(polled) && polled.value._tag === "Complete";
      }
      expect(done).toBe(true);
    } finally {
      await a.dispose();
      await b.dispose();
    }
  };
  it(
    "wakes a run it holds when a worker completes its deferred",
    wakes("api", "worker"),
  );
  it(
    "wakes a run it holds when another api process completes its deferred",
    wakes("api", "api"),
  );
});
