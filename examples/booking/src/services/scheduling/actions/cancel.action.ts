import {
  Conflict,
  emitEvent,
  NotFound,
  runInTransaction,
} from "@brickkit/core";
import { eq } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Booking } from "../booking.schema";
import { events } from "../scheduling.events";
import { scheduling } from "../scheduling.service";
import { bookings } from "../tables/booking.table";

export const cancel = scheduling.action({
  name: "cancel",
  input: Schema.Struct({ id: Schema.String }),
  output: Booking,
  rateLimit: [{ per: "ip", max: 30, windowMs: 60_000 }],
  public: true,
  execute: function* ({ input, ctx }) {
    return yield* runInTransaction(ctx.db, (tx) =>
      Effect.gen(function* () {
        const [booking] = yield* tx
          .select()
          .from(bookings)
          .where(eq(bookings.id, input.id))
          .limit(1);
        if (!booking)
          return yield* new NotFound({ message: "No such booking" });
        if (booking.status === "cancelled")
          return yield* new Conflict({
            message: "Booking is already cancelled",
          });
        yield* tx
          .update(bookings)
          .set({ status: "cancelled" })
          .where(eq(bookings.id, booking.id));
        yield* emitEvent(events.bookingCancelled, {
          bookingId: booking.id,
          startsAt: booking.startsAt.toISOString(),
        });
        return { ...booking, status: "cancelled" } as const;
      }),
    );
  },
});
