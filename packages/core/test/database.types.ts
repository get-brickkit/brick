// Compile-time checks for `$client`, the client a database runs on: `bun run typecheck` fails when one regresses.
import type { SqliteClient } from "@effect/sql-sqlite-bun/SqliteClient";
import type { PgClient } from "@effect/sql-pg/PgClient";
import { pgTable, text } from "drizzle-orm/pg-core";
import { integer, sqliteTable } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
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

const postgres = (_client: PgClient) => {};
const sqlite = (_client: SqliteClient) => {};

Effect.gen(function* () {
  for (const database of [hosted, url]) {
    const { $client } = yield* database.Database;
    postgres($client);
    // @ts-expect-error it is not SQLite's
    sqlite($client);
  }
  const { $client } = yield* file.Database;
  sqlite($client);
  // @ts-expect-error it is not Postgres's
  postgres($client);
  postgres((yield* Brick.createPostgresDatabase({ url: "x" })).$client);
  sqlite((yield* Brick.createSQLiteDatabase()).$client);
});

const shop = Brick.Service("shop", { database: hosted });
shop.action({
  name: "pay",
  execute: function* ({ ctx }) {
    postgres(ctx.db.$client);
    yield* insert(ctx.db);
    yield* Brick.runInTransaction(ctx.db, (tx) => {
      // @ts-expect-error drizzle sets no $client on a transaction
      void tx.$client;
      return Effect.andThen(
        insert(tx),
        // One in another has none either, and is a database like the first.
        Brick.runInTransaction(tx, (inner) => {
          // @ts-expect-error drizzle sets no $client on a transaction
          void inner.$client;
          return insert(inner);
        }),
      );
    });
    yield* ctx.db.transaction((tx) => {
      // @ts-expect-error drizzle sets no $client on a transaction
      void tx.$client;
      return insert(tx);
    });
  },
});
const notebook = Brick.Service("notebook", { database: file });
notebook.action({
  name: "write",
  execute: function* ({ ctx }) {
    sqlite(ctx.db.$client);
    yield* Brick.runInTransaction(ctx.db, (tx) => {
      // @ts-expect-error drizzle sets no $client on a transaction
      void tx.$client;
      return tx.insert(notes).values({ id: 1 });
    });
  },
});

/** A helper that takes the app's database, and a transaction on it. */
const insert = (db: Omit<typeof hosted.Database.Service, "$client">) =>
  db.insert(orders).values({ id: "1" });
declare const untyped: any;
Brick.runInTransaction(untyped, (tx) => tx.anything());
