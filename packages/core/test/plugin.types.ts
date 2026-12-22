// Compile-time checks: `bun run typecheck` fails when an inference regresses.
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Schema } from "effect";
import * as Brick from "../src";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
const assert = <_T extends true>() => {};

// A plugin takes no deps: its services come from the app's layer.
export const plain = Brick.Plugin({
  name: "@acme/brick-plain",
  service: ({ service, ...setup }) => {
    // @ts-expect-error the setup has no deps
    void setup.deps;
    service.action({
      name: "plain.run",
      execute: () => Effect.succeed(null),
    });
  },
});

// @ts-expect-error a manifest declares no deps
Brick.Plugin({ name: "@acme/brick-deps", deps: {}, app: () => {} });

const orders = Brick.Service("orders", {});
orders.use(plain());
orders.use(plain({}, { prefix: "p_" }));
// @ts-expect-error installing takes no deps
orders.use(plain({}, { deps: {} }));

// A plugin action's `ctx.db` queries and `recordAudit` fail with Brick's
// infrastructure errors, so the action needs no `Effect.orDie`, and its
// `service` goes to `crud` without a cast.
const items = sqliteTable("plugin_types_items", {
  id: text("id").primaryKey(),
});
export const typed = Brick.Plugin({
  name: "@acme/brick-typed",
  tables: ({ table, text }) => ({
    notes: table("notes", { id: text("id").primaryKey() }),
  }),
  resource: ({ routes, tables }) => {
    const count = routes.action({
      name: "count",
      method: "POST",
      path: "/count",
      public: true,
      output: Schema.Struct({ n: Schema.Number }),
      execute: ({ ctx }) =>
        Effect.gen(function* () {
          const rows = yield* ctx.db.select().from(tables.notes);
          yield* Brick.recordAudit(ctx, { resource: "note" });
          return { n: rows.length };
        }),
    });
    assert<
      Equal<Effect.Error<ReturnType<typeof count.run>>, Brick.StandardError>
    >();
    return { count };
  },
  service: ({ service }) =>
    Brick.crud(service, {
      name: "item",
      table: items,
      access: "public",
      fields: { id: { read: true } },
    }),
});
