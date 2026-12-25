import { describe, expect, it } from "bun:test";
import { Effect, Layer, ManagedRuntime } from "effect";
import * as Brick from "../src";
import { messagesOf } from "./postgres";

const at = new Date("2026-12-25T10:11:12.000Z");
const note = (id: string) => ({ id, body: `body of ${id}`, at });

interface Fixture {
  database: Brick.AnyDatabaseHandle;
  notes: any;
  run(effect: Effect.Effect<any, any, any>): Promise<any>;
  /** The promise database as a layer of the app gets it, outside any transaction. */
  promised: any;
  ids(): Promise<string[]>;
  close(): Promise<void>;
}

/** Runs `use` on a database that holds an empty `notes`, and closes it after. */
export async function withPromiseDatabase(
  database: Brick.AnyDatabaseHandle,
  use: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const runtime = ManagedRuntime.make(
    Layer.effectDiscard(Brick.syncSchema(database)).pipe(
      Layer.provideMerge(database.layer),
    ),
  );
  const run = (effect: Effect.Effect<any, any, any>): Promise<any> =>
    runtime.runPromise(effect);
  const { notes } = database.tables as { notes: any };
  try {
    await use({
      database,
      notes,
      run,
      promised: await run(Brick.PromiseDatabase(database)),
      ids: async () => {
        const rows = await run(
          Effect.flatMap(database.Database, (db: any) =>
            db.select({ id: notes.id }).from(notes).orderBy(notes.id),
          ),
        );
        return rows.map((row: { id: string }) => row.id);
      },
      close: () => runtime.dispose(),
    });
  } finally {
    await runtime.dispose();
  }
}

/** The error a promise must reject with. */
export const rejected = (promise: PromiseLike<unknown>): Promise<unknown> =>
  Promise.resolve(promise).then(
    () => {
      throw new Error("expected a rejection");
    },
    (error: unknown) => error,
  );

/**
 * What a database whose only connection is taken does: a query that waits for
 * the transaction around it would wait forever.
 */
export const failsWhenNoConnectionIsFree = ({
  promised,
  notes,
  ids,
}: Fixture) =>
  promised
    .transaction(async (tx: any) => {
      const errors = await Promise.all([
        rejected(promised.insert(notes).values(note("query"))),
        rejected(
          promised.transaction((other: any) =>
            other.insert(notes).values(note("transaction")),
          ),
        ),
        // The savepoint that is open holds the turn of the next one.
        tx.transaction(() => rejected(tx.transaction(async () => {}))),
      ]);
      for (const error of errors)
        expect(messagesOf(error)).toContain(
          "no connection was free for 10 seconds",
        );
      // The transaction ran for longer than the limit, and still commits.
      await tx.insert(notes).values(note("kept"));
    })
    .then(async () => {
      expect(await ids()).toEqual(["kept"]);
      await promised.insert(notes).values(note("later"));
      expect(await ids()).toEqual(["kept", "later"]);
    });

/** What `Brick.PromiseDatabase` does on either engine. `make` gives a database whose `notes` has an `id`, a `body` and a date, `at`. */
export function promiseDatabaseSuite(
  engine: string,
  make: () => Brick.AnyDatabaseHandle,
) {
  const test = (name: string, use: (fixture: Fixture) => Promise<void>) =>
    it(name, () => withPromiseDatabase(make(), use));

  describe(`Brick.PromiseDatabase on ${engine}`, () => {
    test("writes and reads with await", async ({ promised, notes, ids }) => {
      expect(
        await promised.insert(notes).values(note("a")).returning(),
      ).toEqual([note("a")]);
      expect(await ids()).toEqual(["a"]);
      await promised.update(notes).set({ body: "new" });
      const changed = { ...note("a"), body: "new" };
      expect(await promised.select().from(notes)).toEqual([changed]);
      expect(await promised.query.notes.findFirst()).toEqual(changed);
      expect(await promised.$count(notes)).toBe(1);
    });

    test("commits a transaction, and undoes one whose callback rejects", async ({
      promised,
      notes,
      ids,
    }) => {
      const result = await promised.transaction(async (tx: any) => {
        await tx.insert(notes).values(note("kept"));
        return "done";
      });
      expect(result).toBe("done");
      const mistake = new Error("changed my mind");
      expect(
        await rejected(
          promised.transaction(async (tx: any) => {
            await tx.insert(notes).values(note("undone"));
            throw mistake;
          }),
        ),
      ).toBe(mistake);
      await rejected(
        promised.transaction(async (tx: any) => {
          await tx.insert(notes).values(note("undone"));
          tx.rollback();
        }),
      );
      expect(await ids()).toEqual(["kept"]);
    });

    test("undoes only the nested transaction that rejects", async ({
      promised,
      notes,
      ids,
    }) => {
      await promised.transaction(async (tx: any) => {
        await tx.insert(notes).values(note("outer"));
        await rejected(
          tx.transaction(async (inner: any) => {
            await inner.insert(notes).values(note("undone"));
            throw new Error("nested");
          }),
        );
        await tx.transaction((inner: any) =>
          inner.insert(notes).values(note("nested")),
        );
      });
      expect(await ids()).toEqual(["nested", "outer"]);
    });

    test("refuses a query on a transaction that has ended", async ({
      promised,
      notes,
      ids,
    }) => {
      const tx = await promised.transaction(async (open: any) => open);
      const error = await rejected(tx.insert(notes).values(note("late")));
      expect(messagesOf(error)).toContain("transaction has already ended");
      expect(await ids()).toEqual([]);
    });

    test("joins the runInTransaction it is yielded in", async ({
      database,
      notes,
      run,
      ids,
    }) => {
      let joined: any;
      const write = (id: string, outcome: Effect.Effect<void, Error>) =>
        run(
          Effect.flatMap(database.Database, (db: any) =>
            Brick.runInTransaction(db, (tx: any) =>
              Effect.gen(function* () {
                yield* tx.insert(notes).values(note(`${id}-effect`));
                joined = yield* Brick.PromiseDatabase(database);
                yield* Effect.promise(() =>
                  joined.transaction((inner: any) =>
                    inner.insert(notes).values(note(`${id}-promise`)),
                  ),
                );
                yield* outcome;
              }),
            ),
          ),
        );
      await rejected(write("undone", Effect.fail(new Error("undo"))));
      expect(await ids()).toEqual([]);
      await write("kept", Effect.void);
      expect(await ids()).toEqual(["kept-effect", "kept-promise"]);
      const error = await rejected(joined.insert(notes).values(note("late")));
      expect(messagesOf(error)).toContain("transaction has already ended");
      expect(await ids()).toEqual(["kept-effect", "kept-promise"]);
    });

    test("fails once the app has closed the database", async ({
      promised,
      notes,
      close,
    }) => {
      await promised.select().from(notes);
      await close();
      await rejected(promised.select().from(notes));
    });
  });
}
