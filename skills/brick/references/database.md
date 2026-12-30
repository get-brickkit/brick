# Database, migrations and patches

Docs: `https://www.brickkit.dev/docs/database.md`, `/docs/migrations.md`, `/docs/patches.md`, `/docs/audit-log.md`, `/docs/guides/run-a-transaction.md`

```ts title="src/bank.ts"
import * as Brick from "@brickkit/core";
import { eq, sql } from "drizzle-orm";
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { Config, Effect, Layer, Schema } from "effect";

const accounts = pgTable("accounts", {
  id: text("id").primaryKey(),
  balance: integer("balance").notNull(),
});

export const database = Brick.Database("bank", {
  postgres: Config.Redacted("DATABASE_URL"), // or sqlite: "./app.db"
  tables: { accounts },
});
const bank = Brick.Service("bank", { database });

bank.action({
  name: "transfer",
  public: true,
  input: Schema.Struct({
    from: Schema.String,
    to: Schema.String,
    amount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  }),
  output: Schema.Struct({ ok: Schema.Boolean }),
  execute: ({ input, ctx }) =>
    Brick.runInTransaction(ctx.db, (tx) =>
      Effect.gen(function* () {
        const add = (id: string, amount: number) =>
          tx
            .update(accounts)
            .set({ balance: sql`${accounts.balance} + ${amount}` })
            .where(eq(accounts.id, id));
        yield* add(input.from, -input.amount);
        yield* add(input.to, input.amount);
        return { ok: true };
      }),
    ),
});

const Migrated = Layer.effectDiscard(
  Brick.migrateDatabase(database, "./drizzle/bank"),
).pipe(Layer.provide(database.layer));

export default Brick.App({ services: [bank], layer: Migrated });
```

## Declare and query

- Tables come from `drizzle-orm/sqlite-core` or `drizzle-orm/pg-core`. Brick does not re-export them. They need `drizzle-orm@1.0.0-rc.6`.
- SQLite needs Bun. On Node, use Postgres.
- `Brick.Database(name, { tables, sqlite | postgres })` returns a handle. Nothing connects until the app builds its layer.
- Services can share one database: pass each the same handle. Put it in a file of the project, such as `src/database.ts`, and import it by a relative path, so that `brick add` finds it. Each table stays in the folder of the service that owns it.
- Queries are Effects: `yield*` them. `ctx.db` is the database in an action, a listener and a schedule. Elsewhere, use `yield* database.Database`.
- `runInTransaction(ctx.db, (tx) => ...)` commits all or nothing. A nested one is a savepoint. `onTransactionCommit(effect)` runs work after the commit.
- `db.$client` is the typed `@effect/sql` client, a `PgClient` or a `SqliteClient`. A `tx` has none, and `ctx.db.$client` inside a transaction joins it.
- A raw `execute` returns `{ rows }`, with `Date`s and `bigint`s.
- For a `timestamptz` column that is read as text, use `timestamptzText(name)`.
- `createSQLiteDatabase({ filename, tables })` and `createPostgresDatabase({ url, tables })` open a database without a handle or an app, until the scope closes. Use one in a script: `Effect.scoped(Effect.gen(function* () { const db = yield* createSQLiteDatabase({ tables }); ... }))`. `filename` is `":memory:"` unless set. In an app or a test of one, use `Brick.Database`.

## Tables that Brick needs

- `outboxTable`, `auditTable` and `patchTable` come from `@brickkit/core`, and `scheduleTable` from `@brickkit/schedules`. Each takes `"sqlite"` or `"postgres"`. Add it to `tables`, and your migrations create it.
- With an `auditTable`, Brick writes a row for each change that the service makes. The service then needs a middleware with an `identity`: see `auth.md`.

## Migrations

- After a table changes, run `brick db generate` and read the SQL. A rename can come out as a drop and an add, which loses the data.
- After two git branches with migrations are merged, `brick db generate` combines them when they changed different tables that do not depend on each other's change. Otherwise it stops and prints how to go on: `/docs/cli/db.md`. When databases you keep ran the branches, the way on is `brick db generate --merge`: keep every old migration as it is. It does not help when one branch drops or renames what the other changes, or both add or both drop the same column: then migrating can fail, which changes nothing, and the docs page says how to go on. Commit every `snapshot.json`: without the last one of a merged branch, `generate` writes that change again.
- `brick db migrate` applies the folder in a deploy step. `migrateDatabase(database, folder)` does it in a layer when the app starts. The folder holds one `<timestamp>_<name>/migration.sql` per migration. It is relative to the working folder, and `brick build` leaves it out: a missing one fails with both paths.
- On SQLite, a table rebuild that `drizzle-kit` wrote keeps a column from another git branch when it is migrated through Brick. Do not edit the rebuild for it. Deploy the `snapshot.json` files with the SQL (`meta/` in a folder of Brick 0.16): without them, migrating stops when a rebuild leaves out a column that has values. The message says whether to restore a snapshot. For a column that the migrations before the rebuild do not explain (`brick db push`, SQL by hand, a rebased branch), restoring does not keep it: back up the database and follow `/docs/migrations.md`, "A column that no migration explains". A SQLite migration that Brick 0.16 wrote, and that rebuilds a table and also adds or renames a column, writes the column's name as a text in every old row: correct its `SELECT` before it runs, as `/docs/cli/db.md` shows. `brick db generate` names each such file, table and column once, when it moves the folder of 0.16. In a merged `meta/_journal.json`, give each entry its own number, SQL file and snapshot.
- Processes that migrate at the same time take turns, with a Postgres advisory lock or the SQLite write lock. An API and a worker that start together may both migrate.
- `syncSchema(database)` creates the missing tables, and takes turns in the same way. Use it in tests, not in production.
- Follow the project's own scripts when it has them.

## Patches change rows once

```ts title="src/migrate.ts"
import * as Brick from "@brickkit/core";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { database } from "./bank";

const removeEmptyAccounts = Brick.Patch({
  name: "2026-12-25 remove empty accounts", // never rename a shipped patch
  run: (tx) => tx.execute(sql`delete from accounts where balance = 0`),
});

await Effect.runPromise(
  Effect.gen(function* () {
    yield* Brick.migrateDatabase(database, "./drizzle/bank");
    yield* Brick.runPatches(database, [removeEmptyAccounts]);
  }).pipe(Effect.provide(database.layer)),
);
```

- A backfill, a set of installed records or a one-off fix is a `Brick.Patch`, not a migration. `runPatches` runs each one once per database, after `migrateDatabase`.
- Each patch runs in a transaction. `transaction: false` turns that off, for `create index concurrently` or a batched backfill.
- Return `Brick.Patch.incomplete(reason)` when the patch cannot finish yet. It runs again next time.
- `runPatches` fails when an applied name is missing from the list. List a deleted patch in `retired`. `dryRun: true` only names what would run.

## A library that awaits its queries

- `yield* Brick.PromiseDatabase(database)` is the same database with promises, for a library such as Better Auth's Drizzle adapter. It uses the same connections, so never open a second pool.
- Yielded inside `runInTransaction`, it joins that transaction.
- Yielded in a layer, it joins none. Do not query that one inside a transaction: it needs a second connection, and fails after 10 seconds without one.
- `auth.md` has Better Auth on Postgres.

## A database without a URL

- `Brick.Database("shop", { engine: "postgres", tables })` runs on the `PgClient` that the host provides under `database.Client`: `Layer.effect(database.Client)(PgClient.PgClient)`.
- It works only where a host or the app's `layer` provides that client. Without it, the app is a type error.
- `brick db generate` works on it. `brick db migrate` and `push` refuse it, so run `migrateDatabase` in a script: `/docs/migrations.md` has one.
