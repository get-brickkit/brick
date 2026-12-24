import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { pgTable, text } from "drizzle-orm/pg-core";
import { Effect, Schema } from "effect";
import {
  postgresFixture,
  requireDatabase,
  unique,
  useDatabase,
} from "./postgres";

const url = requireDatabase("commands.postgres");
const suite = url ? describe : describe.skip;
useDatabase();

class NotPaid extends Schema.TaggedError<NotPaid>()(
  "NotPaid",
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

suite("commands on Postgres", () => {
  it("lets one of many commands sent together through", async () => {
    const orders = pgTable(`orders_${unique()}`, {
      id: text("id").primaryKey(),
      status: text("status").notNull(),
    });
    const { service, run, db } = postgresFixture(url!, { orders }, { max: 8 });
    const ship: any = service
      .resource({ name: "order", table: orders })
      .command("ship", {
        public: true,
        access: "public",
        errors: [NotPaid],
        decide: (row: any) =>
          row.status === "paid"
            ? { set: { status: "shipped" } }
            : new NotPaid({ message: "Only paid orders can ship" }),
      } as any);
    await db((db) => db.insert(orders).values({ id: "1", status: "paid" }));
    for (let round = 0; round < 5; round++) {
      await db((db) =>
        db.update(orders).set({ status: "paid" }).where(eq(orders.id, "1")),
      );
      const shipped = await run(
        Effect.all(
          Array.from({ length: 16 }, () =>
            ship.run({ id: "1" }).pipe(
              Effect.as(1),
              Effect.catchIf(
                (error: unknown) => error instanceof NotPaid,
                () => Effect.succeed(0),
              ),
            ),
          ) as Effect.Effect<number, any, any>[],
          { concurrency: "unbounded" },
        ),
      );
      expect(shipped.filter(Boolean)).toHaveLength(1);
    }
  });
});
