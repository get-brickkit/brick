// Databases without a URL: each runs on the client the host provides for its name.
import { describe, expect, it } from "bun:test";
import * as PgClient from "@effect/sql-pg/PgClient";
import { sql } from "drizzle-orm";
import { pgTable, text } from "drizzle-orm/pg-core";
import { Effect, Layer, Redacted, Schema } from "effect";
import { HttpRouter } from "effect/http";
import * as Brick from "../src";
import { waitFor } from "./events-helpers";
import {
  cleanupAfterAll,
  requireDatabase,
  unique,
  useDatabase,
} from "./postgres";

const url = requireDatabase("layer.postgres");
const suite = url ? describe : describe.skip;
useDatabase();

/** A client of its own that Postgres knows by `applicationName`, under the key of a database. */
const clientFor = <Name extends string>(
  database: Pick<Brick.HostedDatabase<Name, unknown>, "Client">,
  applicationName: string,
) =>
  Layer.effect(database.Client)(PgClient.PgClient).pipe(
    Layer.provide(
      PgClient.layer({ url: Redacted.make(url!), applicationName }),
    ),
  );

suite("a database without a URL", () => {
  const id = unique();
  const orders = pgTable(`orders_${id}`, { id: text("id").primaryKey() });
  const calls = pgTable(`calls_${id}`, { id: text("id").primaryKey() });
  const outbox = Brick.outboxTable("postgres", { name: `outbox_${id}` });
  cleanupAfterAll(
    `drop table if exists "orders_${id}", "calls_${id}", "outbox_${id}" cascade`,
  );
  const shop = Brick.Database("shop", {
    engine: "postgres",
    tables: { orders, outbox },
  });
  const phone = Brick.Database("phone", {
    engine: "postgres",
    tables: { calls },
  });

  it("runs on the client of its name, and shares the host's layer", async () => {
    const ordersService = Brick.Service("orders", {
      database: shop,
      events: { placed: Schema.Struct({ id: Schema.String }) },
    });
    const callsService = Brick.Service("calls", { database: phone });
    const whoAmI = (db: { execute: (query: any) => Effect.Effect<any, any> }) =>
      Effect.map(
        Effect.orDie(
          db.execute(sql`select current_setting('application_name') as name`),
        ),
        ({ rows }) => rows[0].name as string,
      );
    ordersService.action({
      name: "place",
      input: Schema.Struct({ id: Schema.String }),
      execute: ({ input, ctx }) =>
        Brick.runInTransaction(ctx.db, (tx) =>
          Effect.gen(function* () {
            yield* tx.insert(orders).values(input);
            yield* Brick.emitEvent(ordersService.events.placed, input);
            return yield* whoAmI(tx);
          }),
        ),
    });
    callsService.action({
      name: "who",
      method: "GET",
      execute: ({ ctx }) => whoAmI(ctx.db),
    });
    // A listener on the other database, with that one's `ctx.db`.
    callsService.listener({
      name: "call",
      on: ordersService.events.placed,
      run: ({ payload, ctx }) =>
        Effect.asVoid(ctx.db.insert(calls).values(payload)),
    });

    const Databases = Layer.mergeAll(shop.layer, phone.layer).pipe(
      Layer.provideMerge(
        Layer.merge(
          clientFor(shop, `shop_${id}`),
          clientFor(phone, `phone_${id}`),
        ),
      ),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(
      Brick.layer(
        Brick.App({
          services: [ordersService, callsService],
          requestLogging: false,
          docs: false,
          events: { dispatch: { intervalMs: 20 } },
        }),
      ).pipe(
        Layer.provide(
          Layer.effectDiscard(
            Effect.orDie(
              Effect.andThen(Brick.syncSchema(shop), Brick.syncSchema(phone)),
            ),
          ),
        ),
        Layer.provide(Databases),
      ),
      { disableLogger: true },
    );
    const placed = await handler(
      new Request("http://host/api/orders/place", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "o1" }),
      }),
    );
    expect([placed.status, await placed.text()]).toEqual([200, `shop_${id}`]);
    const who = await handler(new Request("http://host/api/calls/who"));
    expect(await who.text()).toBe(`phone_${id}`);

    const check = Brick.Database("check", {
      postgres: url!,
      tables: { calls },
    });
    await waitFor(() =>
      Effect.runPromise(
        check.Database.use((db) => db.select().from(calls)).pipe(
          Effect.map((rows) => rows.length === 1 && rows[0]!.id === "o1"),
          Effect.provide(check.layer),
        ),
      ),
    );
    await dispose();
  });

  it("says what is missing when nothing provides the client", async () => {
    const service = Brick.Service("orders", { database: shop });
    const app = Brick.App({ services: [service], requestLogging: false });
    await expect((app as unknown as Brick.App).start()).rejects.toThrow(
      'nothing provides the Postgres client of the database "shop"',
    );
  });
});
