import { Cause, Effect, ManagedRuntime } from "effect";
import { pgTable, text as pgText } from "drizzle-orm/pg-core";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  type DatabaseHandle,
  defineDatabase,
  definePatch,
  migrateDatabase,
  runPatches,
  syncSchema,
} from "../../src";

export type Step = "sync" | "migrate" | "patches";

/** One process's schema setup on a database of one table, as an app's layer runs it at start. */
export function schemaSetup(
  step: Step,
  target: string,
  name: string,
  folder?: string,
) {
  const postgres = target.startsWith("postgres");
  const table = postgres
    ? pgTable(name, { id: pgText("id").primaryKey() })
    : sqliteTable(name, { id: text("id").primaryKey() });
  // One engine or the other, chosen at run time: the type of either.
  const database = (
    postgres
      ? defineDatabase({ postgres: target, tables: { table } })
      : defineDatabase({ sqlite: target, tables: { table } })
  ) as DatabaseHandle<any, any>;
  const setup = {
    sync: syncSchema(database),
    migrate: migrateDatabase(database, folder!),
    patches: Effect.andThen(
      syncSchema(database),
      runPatches(database, [
        definePatch({
          name: `seed ${name}`,
          run: (tx) => tx.insert(table).values({ id: String(Math.random()) }),
        }),
      ]),
    ),
  }[step] as Effect.Effect<unknown, unknown, never>;
  return { runtime: ManagedRuntime.make(database.layer), database, setup };
}

// As a process: opens the database, then waits for a line on stdin, so the test
// starts every process's setup at the same moment.
// Usage: <sync|migrate|patches> <postgres url | sqlite file> <table> [folder]
if (import.meta.main) {
  const [step, target, name, folder] = process.argv.slice(2) as [
    Step,
    string,
    string,
    string?,
  ];
  const { runtime, database, setup } = schemaSetup(step, target, name, folder);
  await runtime.runPromise(database.Database);
  process.stdout.write("ready\n");
  await new Promise((go) => process.stdin.once("data", go));
  const exit = await runtime.runPromiseExit(setup);
  await runtime.dispose();
  if (exit._tag === "Failure") {
    console.error(Cause.pretty(exit.cause));
    process.exit(1);
  }
  process.exit(0);
}
