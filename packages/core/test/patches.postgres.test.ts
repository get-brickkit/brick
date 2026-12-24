import { describe, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import * as PgClient from "@effect/sql-pg/PgClient";
import { Effect, Layer, ManagedRuntime, Redacted } from "effect";
import * as Brick from "../src";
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
      const other = Brick.Database("other", {
        postgres: url,
        tables: f.database.tables,
        max: 3,
      });
      const otherRuntime = ManagedRuntime.make(other.layer);
      try {
        const slow = Brick.Patch({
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
          f.run(Brick.runPatches(f.database, list)),
          otherRuntime.runPromise(Brick.runPatches(other, list)),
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
      const other = Brick.Database("other", {
        postgres: url,
        tables: f.database.tables,
        max: 3,
      });
      const otherRuntime = ManagedRuntime.make(other.layer);
      try {
        const notes = (f.database.tables as any).notes;
        const own = Brick.Patch({
          name: "own",
          transaction: false,
          run: (db) =>
            Effect.andThen(
              Effect.sleep("300 millis"),
              db.insert(notes).values({ body: "own" }),
            ),
        });
        await Promise.all([
          f.run(Brick.runPatches(f.database, [own])),
          otherRuntime.runPromise(Brick.runPatches(other, [own])),
        ]);
        expect(await f.bodies()).toEqual(["own"]);
      } finally {
        await otherRuntime.dispose();
      }
    });

    it("lifts the statement timeout for a patch", async () => {
      const f = await patchFixture("postgres", url);
      const limited = Brick.Database("limited", {
        postgres: url,
        tables: f.database.tables,
        max: 3,
        statementTimeout: 150,
      });
      const runtime = ManagedRuntime.make(limited.layer);
      try {
        const long = Brick.Patch({
          name: "long",
          run: (tx) => tx.execute(sql`select pg_sleep(0.4)`),
        });
        expect(
          await runtime.runPromise(Brick.runPatches(limited, [long])),
        ).toEqual(["long"]);
      } finally {
        await runtime.dispose();
      }
    });

    /** A second pool on the fixture's database, as another deploy has. */
    const secondRunner = async (
      f: Awaited<ReturnType<typeof patchFixture>>,
      use: (
        database: Brick.AnyDatabaseHandle,
        run: (effect: Effect.Effect<any, any, any>) => Promise<any>,
      ) => Promise<void>,
      statementTimeout?: number,
    ) => {
      const database = Brick.Database("limited", {
        postgres: url,
        tables: f.database.tables,
        max: 2,
        ...(statementTimeout !== undefined && { statementTimeout }),
      });
      const runtime = ManagedRuntime.make(database.layer);
      try {
        await use(database, (effect) => runtime.runPromise(effect as any));
      } finally {
        await runtime.dispose();
      }
    };

    it("waits for a runner that outlasts the statement timeout", async () => {
      const f = await patchFixture("postgres", url);
      await secondRunner(
        f,
        async (limited, run) => {
          const began = Promise.withResolvers<void>();
          const slow = Brick.Patch({
            name: "slow",
            run: () =>
              Effect.andThen(
                Effect.sync(() => began.resolve()),
                Effect.sleep("500 millis"),
              ),
          });
          const first = f.run(Brick.runPatches(f.database, [slow]));
          await began.promise;
          expect(await run(Brick.runPatches(limited, [slow]))).toEqual([]);
          expect(await first).toEqual(["slow"]);
        },
        150,
      );
    });

    it("lets a patch create an index concurrently while another runner waits", async () => {
      const f = await patchFixture("postgres", url);
      await secondRunner(f, async (other, run) => {
        const index = Brick.Patch({
          name: "index",
          transaction: false,
          run: (db) =>
            Effect.andThen(
              Effect.sleep("300 millis"),
              db.execute(
                sql`create index concurrently on ${(f.database.tables as any).notes} (body)`,
              ),
            ),
        });
        const both = Promise.all([
          f.run(Brick.runPatches(f.database, [index])),
          run(Brick.runPatches(other, [index])),
        ]);
        const ran = await Promise.race([
          both,
          Bun.sleep(10_000).then(() => "the runners wait for each other"),
        ]);
        expect([ran].flat(2)).toEqual(["index"]);
      });
    }, 30_000);

    it("lifts the statement timeout for a patch that manages its own transactions, and puts it back", async () => {
      const f = await patchFixture("postgres", url);
      await secondRunner(
        f,
        async (limited, run) => {
          const slow = sql`select pg_sleep(0.4)`;
          const own = (name: string, use: (db: any) => any) =>
            Brick.Patch({ name, transaction: false, run: use });
          const timeouts = () =>
            run(
              Effect.flatMap(limited.Database, (db: any) =>
                // Two at once, so both connections of the pool answer.
                Effect.all(
                  [1, 2].map(() =>
                    db.execute(
                      sql`select current_setting('statement_timeout') as value, pg_sleep(0.05)`,
                    ),
                  ),
                  { concurrency: 2 },
                ),
              ),
            ).then((results) =>
              results.map((result: any) => result.rows[0].value),
            );

          const long = own("long", (db) =>
            Effect.gen(function* () {
              yield* db.execute(slow);
              yield* db.transaction((tx: any) => tx.execute(slow), {
                isolationLevel: "serializable",
              });
              const service: any = yield* limited.Database;
              yield* service.execute(slow);
            }),
          );
          expect(await run(Brick.runPatches(limited, [long]))).toEqual([
            "long",
          ]);
          expect(await timeouts()).toEqual(["150ms", "150ms"]);

          const fails = own("next", (db) => db.execute(sql`select 1 / 0`));
          await run(Effect.flip(Brick.runPatches(limited, [long, fails])));
          expect(await timeouts()).toEqual(["150ms", "150ms"]);

          const stuck = own("next", (db) =>
            db.execute(sql`select pg_sleep(60)`),
          );
          await run(
            Effect.timeoutOption(
              Brick.runPatches(limited, [long, stuck]),
              "500 millis",
            ),
          );
          expect(await timeouts()).toEqual(["150ms", "150ms"]);

          // The interrupted run gave the lock back.
          const next = own("next", () => Effect.void);
          expect(await run(Brick.runPatches(limited, [long, next]))).toEqual([
            "next",
          ]);
        },
        150,
      );
    });

    it("refuses a pool of one connection, which cannot hold the lock and run a patch", async () => {
      const f = await patchFixture("postgres", url);
      const { tables } = f.database;
      const single = Brick.Database("single", {
        postgres: url,
        tables,
        max: 1,
      });
      const hosted = Brick.Database("single", {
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
            Effect.flip(
              Brick.runPatches(database, [f.note("a")]),
            ) as Effect.Effect<unknown, never, never>,
          );
          expect((error as Error).message).toContain("a Postgres pool of one");
        } finally {
          await runtime.dispose();
        }
      }
    });
  });
}
