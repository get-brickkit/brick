import { describe, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import { pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import * as Brick from "../src";
import {
  cleanupAfterAll,
  requireDatabase,
  unique,
  useDatabase,
} from "./postgres";
import {
  failsWhenNoConnectionIsFree,
  promiseDatabaseSuite,
  withPromiseDatabase,
} from "./promise-database-suite";

const url = requireDatabase("promise-database.postgres");
const suite = url ? describe : describe.skip;
useDatabase();

const make = (options: Brick.PostgresOptions = {}) => {
  const name = `notes_${unique()}`;
  cleanupAfterAll(`drop table if exists "${name}"`);
  const notes = pgTable(name, {
    id: text("id").primaryKey(),
    body: text("body").notNull(),
    at: timestamp("at").notNull(),
  });
  return Brick.Database("notes", {
    postgres: url!,
    tables: { notes },
    ...options,
  });
};

suite("Postgres", () => {
  promiseDatabaseSuite("Postgres", make);

  describe("Brick.PromiseDatabase on Postgres only", () => {
    it("uses the pool of the database and opens no connection of its own", () => {
      const applicationName = `promise_${unique()}`;
      return withPromiseDatabase(
        make({ max: 1, applicationName }),
        async ({ promised, database, run }) => {
          const backend = sql`select pg_backend_pid() as pid, (select count(*)::int from pg_stat_activity where application_name = ${applicationName}) as connections`;
          const mine = await promised.execute(backend);
          const effects = await run(
            Effect.flatMap(database.Database, (db: any) => db.execute(backend)),
          );
          expect(mine.rows).toEqual(effects.rows);
          expect(mine.rows[0].connections).toBe(1);
        },
      );
    });

    it(
      "fails instead of waiting for the transactions that hold the pool",
      () => withPromiseDatabase(make({ max: 1 }), failsWhenNoConnectionIsFree),
      30_000,
    );

    it("says how many rows a write changed", () =>
      withPromiseDatabase(make(), async ({ promised, notes }) => {
        const at = new Date(0);
        const { rowCount } = await promised.insert(notes).values([
          { id: "a", body: "", at },
          { id: "b", body: "", at },
        ]);
        expect(rowCount).toBe(2);
      }));

    it("runs a transaction with the isolation level it is given", () =>
      withPromiseDatabase(make(), async ({ promised }) => {
        const level = await promised.transaction(
          (tx: any) => tx.execute(sql`show transaction_isolation`),
          { isolationLevel: "serializable" },
        );
        expect(level.rows).toEqual([{ transaction_isolation: "serializable" }]);
      }));

    it("joins no transaction when it was yielded outside of it", () =>
      withPromiseDatabase(
        make(),
        async ({ promised, database, notes, run, ids }) => {
          await run(
            Effect.flatMap(database.Database, (db: any) =>
              Brick.runInTransaction(db, () =>
                Effect.andThen(
                  Effect.promise(() =>
                    promised
                      .insert(notes)
                      .values({ id: "own", body: "", at: new Date(0) }),
                  ),
                  Effect.fail("undo"),
                ),
              ),
            ).pipe(Effect.ignore),
          );
          expect(await ids()).toEqual(["own"]);
        },
      ));
  });
});
