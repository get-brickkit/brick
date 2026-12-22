import { describe, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import * as PgClient from "@effect/sql-pg/PgClient";
import { Effect, Layer, ManagedRuntime, Redacted } from "effect";
import { defineDatabase, definePatch, runPatches } from "../src";
import { patchFixture, patchSuite } from "./patches-suite";
import { requireDatabase, useDatabase } from "./postgres";

const url = requireDatabase("patches.postgres");

useDatabase();

if (url) {
  patchSuite("postgres", () => patchFixture("postgres", url), []);

  describe("patches on postgres, run by two processes", () => {
    it("runs each patch once when two runners start together", async () => {
      const f = await patchFixture("postgres", url);
      // Its own pool, as a second deploy has.
      const other = defineDatabase({
        postgres: url,
        tables: f.database.tables,
        max: 3,
      });
      const otherRuntime = ManagedRuntime.make(other.layer);
      try {
        const slow = definePatch({
          name: "slow",
          run: (tx) =>
            Effect.andThen(
              Effect.sleep("300 millis"),
              tx
                .insert((f.database.tables as any).notes)
                .values({ body: "slow" }),
            ),
        });
        const list = [slow, f.note("after")];
        const [first, second] = await Promise.all([
          f.run(runPatches(f.database, list)),
          otherRuntime.runPromise(runPatches(other, list)),
        ]);
        expect([first, second].map((ran) => ran.length).sort()).toEqual([0, 2]);
        expect(await f.bodies()).toEqual(["slow", "after"]);
        expect(await f.applied()).toEqual(["after", "slow"]);
      } finally {
        await otherRuntime.dispose();
      }
    });

    it("holds the lock for a patch that manages its own transactions", async () => {
      const f = await patchFixture("postgres", url);
      const other = defineDatabase({
        postgres: url,
        tables: f.database.tables,
        max: 3,
      });
      const otherRuntime = ManagedRuntime.make(other.layer);
      try {
        const notes = (f.database.tables as any).notes;
        const own = definePatch({
          name: "own",
          transaction: false,
          run: (db) =>
            Effect.andThen(
              Effect.sleep("300 millis"),
              db.insert(notes).values({ body: "own" }),
            ),
        });
        await Promise.all([
          f.run(runPatches(f.database, [own])),
          otherRuntime.runPromise(runPatches(other, [own])),
        ]);
        expect(await f.bodies()).toEqual(["own"]);
      } finally {
        await otherRuntime.dispose();
      }
    });

    it("lifts the statement timeout for a patch", async () => {
      const f = await patchFixture("postgres", url);
      const limited = defineDatabase({
        postgres: url,
        tables: f.database.tables,
        max: 3,
        statementTimeout: 150,
      });
      const runtime = ManagedRuntime.make(limited.layer);
      try {
        const long = definePatch({
          name: "long",
          run: (tx) => tx.execute(sql`select pg_sleep(0.4)`),
        });
        expect(await runtime.runPromise(runPatches(limited, [long]))).toEqual([
          "long",
        ]);
      } finally {
        await runtime.dispose();
      }
    });

    it("refuses a pool of one connection, which cannot hold the lock and run a patch", async () => {
      const f = await patchFixture("postgres", url);
      const { tables } = f.database;
      const single = defineDatabase({ postgres: url, tables, max: 1 });
      const hosted = defineDatabase({
        name: "single",
        engine: "postgres",
        tables,
      });
      const hostedLayer = hosted.layer.pipe(
        Layer.provide(
          Layer.effect(hosted.Client)(PgClient.PgClient).pipe(
            Layer.provide(
              PgClient.layer({ url: Redacted.make(url), maxConnections: 1 }),
            ),
          ),
        ),
      );
      for (const [database, layer] of [
        [single, single.layer],
        [hosted, hostedLayer],
      ] as const) {
        const runtime = ManagedRuntime.make(layer);
        try {
          const error = await runtime.runPromise(
            Effect.flip(runPatches(database, [f.note("a")])) as Effect.Effect<
              unknown,
              never,
              never
            >,
          );
          expect((error as Error).message).toContain("a Postgres pool of one");
        } finally {
          await runtime.dispose();
        }
      }
    });
  });
}
