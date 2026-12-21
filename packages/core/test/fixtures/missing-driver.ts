import { plugin } from "bun";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Layer } from "effect";

// Registered before the package loads, so loading the driver fails as if it were not installed.
plugin({
  name: "hide-sql-pg",
  setup: (build) => {
    build.onLoad({ filter: /@effect[\\/]sql-pg[\\/].*PgClient\.js$/ }, () => {
      throw new Error("Cannot find module '@effect/sql-pg/PgClient'");
    });
  },
});
const Brick = await import("../../src");
const notes = sqliteTable("notes", { id: text("id").primaryKey() });
const exit = await Effect.runPromiseExit(
  Layer.build(
    Brick.Database("notes", { tables: { notes }, postgres: "postgres://x/y" })
      .layer,
  ).pipe(Effect.scoped),
);
const failure =
  exit._tag === "Failure"
    ? exit.cause.reasons.find((reason) => reason._tag === "Fail")
    : undefined;
console.log(
  JSON.stringify({
    exit: exit._tag,
    message: (failure as { error?: Error } | undefined)?.error?.message,
  }),
);
