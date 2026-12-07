import {
  Conflict,
  emitEvent,
  NotFound,
  runInTransaction,
} from "@brickkit/core";
import { and, eq } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Booking } from "../booking.schema";
import { events } from "../scheduling.events";
import { scheduling } from "../scheduling.service";
import { MINUTE } from "../slots";
import { bookings } from "../tables/booking.table";

export const cancel = scheduling.action({
  name: "cancel",
  emits: ["scheduling.bookingCancelled"],
  input: Schema.Struct({ id: Schema.String }),
  output: Booking,
  rateLimit: [{ per: "ip", max: 30, windowMs: MINUTE }],
  public: true,
  execute: function* ({ input, ctx }) {
    return yield* runInTransaction(ctx.db, (tx) =>
      Effect.gen(function* () {
        const [cancelled] = yield* tx
          .update(bookings)
          .set({ status: "cancelled" })
          .where(
            and(eq(bookings.id, input.id), eq(bookings.status, "confirmed")),
          )
          .returning();
        if (!cancelled) {
          const [existing] = yield* tx
            .select({ id: bookings.id })
            .from(bookings)
            .where(eq(bookings.id, input.id))
            .limit(1);
          if (!existing)
            return yield* new NotFound({ message: "No such booking" });
          return yield* new Conflict({
            message: "Booking is already cancelled",
          });
        }
        yield* emitEvent(events.bookingCancelled, {
          bookingId: cancelled.id,
          startsAt: cancelled.startsAt.toISOString(),
        });
        return cancelled;
      }),
    );
  },
});
