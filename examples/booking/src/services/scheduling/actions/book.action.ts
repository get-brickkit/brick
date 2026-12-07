import {
  BadRequest,
  emitEvent,
  NotFound,
  runInTransaction,
} from "@brickkit/core";
import { and, eq, gt, lt } from "drizzle-orm";
import { Clock, Effect, Schema } from "effect";
import { Booking, GuestEmail } from "../booking.schema";
import { SlotTaken } from "../errors";
import { eventTypes } from "../resources/event-type/event-type.table";
import { events } from "../scheduling.events";
import { scheduling } from "../scheduling.service";
import { HORIZON, isSlot, MINUTE } from "../slots";
import { bookings } from "../tables/booking.table";
import { isUniqueViolation } from "../unique-violation";

export const book = scheduling.action({
  name: "book",
  emits: ["scheduling.bookingCreated"],
  input: Schema.Struct({
    eventTypeId: Schema.String,
    startsAt: Schema.Date,
    guestEmail: GuestEmail,
  }),
  output: Booking,
  errors: [SlotTaken],
  rateLimit: [{ per: "ip", max: 5, windowMs: MINUTE }],
  public: true,
  execute: function* ({ input, ctx }) {
    const [eventType] = yield* ctx.db
      .select()
      .from(eventTypes)
      .where(eq(eventTypes.id, input.eventTypeId))
      .limit(1);
    if (!eventType)
      return yield* new NotFound({ message: "No such event type" });

    const now = yield* Clock.currentTimeMillis;
    const start = input.startsAt.getTime();
    if (
      start <= now ||
      start > now + HORIZON ||
      !isSlot(start, eventType.durationMinutes)
    )
      return yield* new BadRequest({
        message: "That time is not one of the host's open slots",
      });

    const booking = {
      id: crypto.randomUUID(),
      hostId: eventType.hostId,
      eventTypeId: eventType.id,
      guestEmail: input.guestEmail,
      startsAt: input.startsAt,
      endsAt: new Date(start + eventType.durationMinutes * MINUTE),
      status: "confirmed",
    } satisfies typeof Booking.Type;
    const taken = new SlotTaken({
      message: "That slot is already booked",
      startsAt: input.startsAt.toISOString(),
    });

    return yield* runInTransaction(ctx.db, (tx) =>
      Effect.gen(function* () {
        const clash = yield* tx
          .select({ id: bookings.id })
          .from(bookings)
          .where(
            and(
              eq(bookings.hostId, booking.hostId),
              eq(bookings.status, "confirmed"),
              lt(bookings.startsAt, booking.endsAt),
              gt(bookings.endsAt, booking.startsAt),
            ),
          )
          .limit(1);
        if (clash.length > 0) return yield* taken;
        yield* tx
          .insert(bookings)
          .values(booking)
          .pipe(Effect.catchIf(isUniqueViolation, () => Effect.fail(taken)));
        yield* emitEvent(events.bookingCreated, {
          bookingId: booking.id,
          startsAt: input.startsAt.toISOString(),
        });
        return booking;
      }),
    );
  },
});
