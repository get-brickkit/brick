import { afterEach, describe, expect, it } from "bun:test";
import { Effect, ManagedRuntime } from "effect";
import { pgTable, text as pgText } from "drizzle-orm/pg-core";
import { sqliteTable, text as sqliteText } from "drizzle-orm/sqlite-core";
import * as Brick from "../src";
import { cleanupAfterAll, unique } from "./postgres";

export type Engine = "sqlite" | "postgres";

/** A database with a `notes` table for patches to write to, and its own patch table. */
export async function patchFixture(engine: Engine, url?: string) {
  const suffix = unique();
  const notes =
    engine === "sqlite"
      ? sqliteTable(`notes_${suffix}`, { body: sqliteText("body").notNull() })
      : pgTable(`notes_${suffix}`, { body: pgText("body").notNull() });
  const patches = Brick.patchTable(engine as "sqlite", {
    name: `patches_${suffix}`,
  });
  const tables = { notes, patches };
  const database: Brick.AnyDatabaseHandle =
    engine === "sqlite"
      ? Brick.Database("main", { sqlite: ":memory:", tables })
      : Brick.Database("main", { postgres: url!, tables, max: 3 });
  const runtime = ManagedRuntime.make(database.layer);
  if (engine === "postgres")
    cleanupAfterAll(
      `drop table if exists "notes_${suffix}", "patches_${suffix}"`,
    );
  const run = (effect: Effect.Effect<any, any, any>): Promise<any> =>
    runtime.runPromise(effect);
  const db = (use: (db: any) => Effect.Effect<any, any, any>): Promise<any> =>
    run(Effect.flatMap(database.Database, use));
  await db((handle) => Brick.syncSchema([notes], handle));
  return {
    database,
    runtime,
    run,
    db,
    notes,
    patches,
    /** What the patches wrote, in order. */
    bodies: async (): Promise<string[]> =>
      (await db((handle) => handle.select().from(notes))).map(
        (row: { body: string }) => row.body,
      ),
    /** The names in the patch table. */
    applied: async (): Promise<string[]> =>
      (await db((handle) => handle.select().from(patches)))
        .map((row: { name: string }) => row.name)
        .sort(),
    /** A patch that writes one note. */
    note: (name: string) =>
      Brick.Patch({
        name,
        run: (tx) => tx.insert(notes).values({ body: name }),
      }),
  };
}

type Fixture = Awaited<ReturnType<typeof patchFixture>>;

/** The behaviour of `runPatches`, which both engines share. */
export function patchSuite(label: string, open: () => Promise<Fixture>) {
  const fixtures: Fixture[] = [];
  const start = async () => {
    const fixture = await open();
    fixtures.push(fixture);
    return fixture;
  };
  afterEach(async () => {
    for (const fixture of fixtures.splice(0)) await fixture.runtime.dispose();
  });

  describe(`patches on ${label}`, () => {
    it("runs the pending patches in order, once", async () => {
      const f = await start();
      const list = [f.note("b"), f.note("a"), f.note("c")];
      expect(await f.run(Brick.runPatches(f.database, list))).toEqual([
        "b",
        "a",
        "c",
      ]);
      expect(await f.bodies()).toEqual(["b", "a", "c"]);
      expect(await f.run(Brick.runPatches(f.database, list))).toEqual([]);
      expect(await f.bodies()).toEqual(["b", "a", "c"]);
    });

    it("skips applied patches and runs the ones added later", async () => {
      const f = await start();
      await f.run(Brick.runPatches(f.database, [f.note("a")]));
      expect(
        await f.run(Brick.runPatches(f.database, [f.note("a"), f.note("b")])),
      ).toEqual(["b"]);
      expect(await f.bodies()).toEqual(["a", "b"]);
    });

    it("records each patch with when it ran and how long it took", async () => {
      const f = await start();
      const before = Date.now();
      await f.run(Brick.runPatches(f.database, [f.note("a")]));
      const [row] = await f.db((db) => db.select().from(f.patches));
      expect(row.name).toBe("a");
      expect(row.durationMs).toBeGreaterThanOrEqual(0);
      expect(row.appliedAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
    });

    it("stops at a failure, undoes it, records nothing for it and runs no later patch", async () => {
      const f = await start();
      const broken = Brick.Patch({
        name: "b",
        run: (tx) =>
          Effect.andThen(
            tx.insert(f.notes).values({ body: "b" }),
            Effect.fail(new Error("boom")),
          ),
      });
      const list = [f.note("a"), broken, f.note("c")];
      const error = await f.run(
        Effect.flip(Brick.runPatches(f.database, list)),
      );
      expect(error.message).toContain('"b" failed');
      expect(error.message).toContain("boom");
      expect(await f.bodies()).toEqual(["a"]);
      expect(await f.applied()).toEqual(["a"]);
    });

    it("treats a throw like a failure", async () => {
      const f = await start();
      const throws = Brick.Patch({
        name: "b",
        run: () =>
          Effect.sync(() => {
            throw new Error("thrown");
          }),
      });
      const error = await f.run(
        Effect.flip(
          Brick.runPatches(f.database, [f.note("a"), throws, f.note("c")]),
        ),
      );
      expect(error.message).toContain("thrown");
      expect(await f.applied()).toEqual(["a"]);
    });

    it("runs a patch that returns Patch.incomplete again next time", async () => {
      const f = await start();
      let ready = false;
      const waits = Brick.Patch({
        name: "waits",
        run: (tx) =>
          Effect.andThen(
            tx.insert(f.notes).values({ body: `try ${ready}` }),
            Effect.succeed(
              ready ? undefined : Brick.Patch.incomplete("not ready"),
            ),
          ),
      });
      const list = [waits, f.note("after")];
      expect(await f.run(Brick.runPatches(f.database, list))).toEqual([
        "after",
      ]);
      expect(await f.applied()).toEqual(["after"]);
      ready = true;
      expect(await f.run(Brick.runPatches(f.database, list))).toEqual([
        "waits",
      ]);
      expect(await f.applied()).toEqual(["after", "waits"]);
      expect(await f.bodies()).toEqual(["try false", "after", "try true"]);
    });

    it("lets a `transaction: false` patch run its own transactions", async () => {
      const f = await start();
      const own = Brick.Patch({
        name: "own",
        transaction: false,
        run: (db) =>
          Effect.gen(function* () {
            yield* Brick.runInTransaction(db, (tx) =>
              tx.insert(f.notes).values({ body: "one" }),
            );
            yield* Brick.runInTransaction(db, (tx) =>
              tx.insert(f.notes).values({ body: "two" }),
            );
            return yield* Effect.fail(new Error("stops half way"));
          }),
      });
      await f.run(Effect.flip(Brick.runPatches(f.database, [own])));
      // Its transactions committed, and a failed patch is still not recorded.
      expect(await f.bodies()).toEqual(["one", "two"]);
      expect(await f.applied()).toEqual([]);
      const fixed = Brick.Patch({
        name: "own",
        transaction: false,
        run: () => Effect.void,
      });
      expect(await f.run(Brick.runPatches(f.database, [fixed]))).toEqual([
        "own",
      ]);
      expect(await f.applied()).toEqual(["own"]);
    });

    it("runs after-commit work only once the patch is committed and recorded", async () => {
      const f = await start();
      const seen: string[][] = [];
      const after = Brick.Patch({
        name: "after",
        run: (tx) =>
          Effect.andThen(
            tx.insert(f.notes).values({ body: "written" }),
            Brick.onTransactionCommit(
              Effect.gen(function* () {
                seen.push([
                  ...(yield* Effect.promise(f.applied)),
                  ...(yield* Effect.promise(f.bodies)),
                ]);
              }),
            ),
          ),
      });
      await f.run(Brick.runPatches(f.database, [after]));
      expect(seen).toEqual([["after", "written"]]);
    });

    it("drops after-commit work of a patch that fails", async () => {
      const f = await start();
      let ran = false;
      const fails = Brick.Patch({
        name: "fails",
        run: () =>
          Effect.andThen(
            Brick.onTransactionCommit(Effect.sync(() => void (ran = true))),
            Effect.fail(new Error("nope")),
          ),
      });
      await f.run(Effect.flip(Brick.runPatches(f.database, [fails])));
      expect(ran).toBe(false);
    });

    it("fails when an applied patch is no longer in the list, unless it is retired", async () => {
      const f = await start();
      await f.run(Brick.runPatches(f.database, [f.note("old name")]));
      const renamed = [f.note("new name")];
      const error = await f.run(
        Effect.flip(Brick.runPatches(f.database, renamed)),
      );
      expect(error.message).toContain("old name");
      expect(error.message).toContain("retired");
      expect(await f.bodies()).toEqual(["old name"]);
      expect(
        await f.run(
          Brick.runPatches(f.database, renamed, { retired: ["old name"] }),
        ),
      ).toEqual(["new name"]);
    });

    it("lists what is pending on a dry run and runs nothing", async () => {
      const f = await start();
      const list = [f.note("a"), f.note("b")];
      expect(
        await f.run(Brick.runPatches(f.database, list, { dryRun: true })),
      ).toEqual(["a", "b"]);
      expect(await f.bodies()).toEqual([]);
      // It did not even create the patch table.
      await expect(
        f.db((db) => db.select().from(f.patches)),
      ).rejects.toBeDefined();
      await f.run(Brick.runPatches(f.database, [list[0]!]));
      expect(
        await f.run(Brick.runPatches(f.database, list, { dryRun: true })),
      ).toEqual(["b"]);
      expect(await f.applied()).toEqual(["a"]);
      const stray = await f.run(
        Effect.flip(Brick.runPatches(f.database, [list[1]!], { dryRun: true })),
      );
      expect(stray.message).toContain("not in the list: a.");
    });

    it("refuses a list that names a patch twice, before it runs anything", async () => {
      const f = await start();
      const error = await f.run(
        Effect.flip(
          Brick.runPatches(f.database, [f.note("a"), f.note("b"), f.note("a")]),
        ),
      );
      expect(error.message).toContain("twice");
      expect(await f.bodies()).toEqual([]);
    });

    it("refuses a name with space around it or no name", () => {
      expect(() => Brick.Patch({ name: "", run: () => Effect.void })).toThrow();
      expect(() =>
        Brick.Patch({ name: " a", run: () => Effect.void }),
      ).toThrow();
    });
  });
}
