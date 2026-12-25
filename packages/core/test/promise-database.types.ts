// Compile-time checks for `Brick.PromiseDatabase`: `bun run typecheck` fails when one regresses.
import { pgTable, text } from "drizzle-orm/pg-core";
import { integer, sqliteTable } from "drizzle-orm/sqlite-core";
import { Context, Effect, Layer } from "effect";
import * as Brick from "../src";

const orders = pgTable("orders", { id: text("id").primaryKey() });
const notes = sqliteTable("notes", { id: integer("id").primaryKey() });
const hosted = Brick.Database("hosted", {
  engine: "postgres",
  tables: { orders },
});
const url = Brick.Database("url", {
  postgres: "postgres://x",
  tables: { orders },
});
const file = Brick.Database("file", { sqlite: ":memory:", tables: { notes } });

const postgres = async (
  db: Brick.PromiseDatabase<typeof hosted> | Brick.PromiseDatabase<typeof url>,
) => {
  const rows: { id: string }[] = await db.select().from(orders);
  const first: { id: string } | undefined = await db.query.orders.findFirst();
  const { rowCount } = await db.insert(orders).values({ id: "a" });
  const count: number | null = rowCount;
  const kept: string = await db.transaction(async (tx) => {
    await tx.insert(orders).values({ id: "b" });
    return "kept";
  });
  // @ts-expect-error the database has no such table
  void db.query.notes;
  return [rows, first, count, kept];
};
const sqlite = async (db: Brick.PromiseDatabase<typeof file>) => {
  const rows: { id: number }[] = await db.select().from(notes);
  const first: { id: number } | undefined = await db.query.notes.findFirst();
  const written: { changes: number; lastInsertRowid: number } = await db
    .insert(notes)
    .values({ id: 2 });
  const kept: string = await db.transaction(async (tx) => {
    await tx.insert(notes).values({ id: 1 });
    return "kept";
  });
  // @ts-expect-error the database has no such table
  void db.query.orders;
  return [rows, first, written, kept];
};

Effect.gen(function* () {
  void postgres(yield* Brick.PromiseDatabase(hosted));
  void postgres(yield* Brick.PromiseDatabase(url));
  void sqlite(yield* Brick.PromiseDatabase(file));
  // @ts-expect-error it is not Postgres's
  void postgres(yield* Brick.PromiseDatabase(file));
});

/** A service of the app holds it, and the layer needs the database and nothing else. */
class Db extends Context.Service<Db, Brick.PromiseDatabase<typeof url>>()(
  "app/Db",
) {}
export const DbLive: Layer.Layer<Db, unknown> = Layer.effect(Db)(
  Brick.PromiseDatabase(url),
).pipe(Layer.provide(url.layer));
// @ts-expect-error the database is missing
export const missing: Layer.Layer<Db> = Layer.effect(Db)(
  Brick.PromiseDatabase(url),
);
