import { describe, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import { Effect, Layer, ManagedRuntime } from "effect";
import * as Brick from "../../core/src";
import { makeListener } from "../../core/src/events/listener";
import { createEvents } from "../../core/src/events/hub";
import { waitFor } from "../../core/test/events-helpers";
import {
  cleanupAfterAll,
  requireDatabase,
  unique,
  useDatabase,
} from "../../core/test/postgres";
import { workflowEngineSuite } from "./workflow-engine-suite";
import { Activity, durable, workflowEngine } from "../src";

const url = requireDatabase("workflows.postgres");
const suite = url ? describe : describe.skip;
useDatabase();

/** Runs a query on the database at `target` and returns its rows. */
const rowsOn = (target: string) => (query: string) => {
  const handle = Brick.Database("handle", {
    tables: {},
    postgres: target,
    max: 1,
  });
  return Effect.runPromise(
    Effect.gen(function* () {
      const db: any = yield* handle.Database;
      return (yield* db.execute(sql.raw(query))).rows as Record<string, any>[];
    }).pipe(Effect.provide(handle.layer)) as Effect.Effect<
      Record<string, any>[]
    >,
  );
};

suite("workflowEngine on Postgres, shared with other processes", () => {
  workflowEngineSuite({
    database: () =>
      Brick.Database("main", { tables: {}, postgres: url!, max: 3 }),
    name: () => {
      const name = `Suite_${unique()}`;
      cleanupAfterAll(
        `delete from brick_workflow_state where run_id in (select run_id from brick_workflow_state where key like 'execution/${name}/%')`,
      );
      return name;
    },
    rows: rowsOn(url!),
    // A schema of its own, so a test that drops the state table drops only its copy.
    isolated: async () => {
      const schema = `wf_${unique()}`;
      await rowsOn(url!)(`create schema "${schema}"`);
      cleanupAfterAll(`drop schema if exists "${schema}" cascade`);
      const target = new URL(url!);
      target.searchParams.set("options", `-c search_path=${schema}`);
      return {
        database: () =>
          Brick.Database("main", {
            tables: {},
            postgres: target.href,
            max: 3,
          }),
        rows: rowsOn(target.href),
      };
    },
  });
});

suite("workflow listeners on Postgres", () => {
  it("runs no workflow in a process that only records events (dispatch: false), and leaves its runs to one that delivers", async () => {
    const suffix = unique();
    const outbox = Brick.outboxTable("postgres", { name: `outbox_${suffix}` });
    cleanupAfterAll(
      `drop table if exists "outbox_${suffix}"`,
      `delete from brick_workflow_state where run_id in (select run_id from brick_workflow_state where key like 'execution/BrickListener/fulfil_${suffix}/%')`,
    );
    const calls: string[] = [];
    let crash = true;
    const listener = () =>
      makeListener({
        name: `fulfil_${suffix}`,
        on: "item.create",
        run: durable(() =>
          Activity.make({
            name: "charge",
            execute: Effect.suspend(() => {
              calls.push("charge");
              return crash ? Effect.never : Effect.void;
            }),
          }),
        ),
      });
    /** One process: events and the engine over the shared database. */
    const process_ = (dispatch: false | object) => {
      const database = Brick.Database("main", {
        postgres: url!,
        tables: { outbox },
        max: 5,
      });
      const service = Brick.Service(`wf_pg_${suffix}`, { database });
      const events = createEvents({ listeners: [listener()], dispatch }, [
        service,
      ]);
      const migrate = Layer.effectDiscard(Brick.syncSchema(database)).pipe(
        Layer.provide(database.layer),
      );
      const runtime = ManagedRuntime.make(
        events.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(database.layer, migrate, workflowEngine(database)),
          ),
        ) as Layer.Layer<any, any, never>,
      );
      const hub = events.bind(runtime);
      const run = (effect: Effect.Effect<any, any, any>): Promise<any> =>
        runtime.runPromise(effect);
      return {
        runtime,
        hub,
        run,
        record: async (payload: unknown) => {
          const db: any = await run(database.Database);
          await run(
            Brick.Events.use((events) =>
              events.transaction(db, {}, (_tx, rec) =>
                rec("item.create", payload),
              ),
            ),
          );
        },
        query: async (text: string): Promise<any[]> =>
          (
            await run(
              Effect.flatMap(database.Database, (db) =>
                db.execute(sql.raw(text)),
              ),
            )
          ).rows,
      };
    };
    const states = (p: ReturnType<typeof process_>) =>
      p.query(
        `select status, owner from brick_workflow_state where key like 'execution/BrickListener/fulfil_${suffix}/%'`,
      );

    const first = process_({ timer: false });
    await first.record({ id: 1 });
    await first.hub.drain();
    await waitFor(() => calls.length === 1);
    await first.runtime.dispose();

    crash = false;
    const recording = process_(false);
    await recording.record({ id: 2 });
    await Bun.sleep(150);
    expect(calls).toEqual(["charge"]);
    expect(await states(recording)).toEqual([
      { status: "running", owner: null },
    ]);
    await recording.runtime.dispose();

    const delivering = process_({ timer: false });
    await delivering.hub.counts();
    await waitFor(() => calls.length === 2);
    await delivering.hub.drain();
    await waitFor(() => calls.length === 3);
    await delivering.runtime.dispose();
  });
});
