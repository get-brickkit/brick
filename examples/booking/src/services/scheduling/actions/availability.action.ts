import { eq, and } from "drizzle-orm";
import { Clock, Schema } from "effect";
import { NotFound } from "@brickkit/core";
import { eventTypes } from "../resources/event-type/event-type.table";
import { scheduling } from "../scheduling.service";
import { daySlots, overlaps, startOfDay } from "../slots";
import { bookings } from "../tables/booking.table";

export const availability = scheduling.action({
  name: "availability",
  method: "GET",
  input: Schema.Struct({ eventTypeId: Schema.String, day: Schema.Date }),
  output: Schema.Struct({ slots: Schema.Array(Schema.Date) }),
  rateLimit: [{ per: "ip", max: 120, windowMs: 60_000 }],
  public: true,
  execute: function* ({ input, ctx }) {
    const [eventType] = yield* ctx.db
      .select()
      .from(eventTypes)
      .where(eq(eventTypes.id, input.eventTypeId))
      .limit(1);
    if (!eventType)
      return yield* new NotFound({ message: "No such event type" });

    const taken = yield* ctx.db
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.hostId, eventType.hostId),
          eq(bookings.status, "confirmed"),
        ),
      );
    const now = yield* Clock.currentTimeMillis;
    const length = eventType.durationMinutes * 60_000;
    const slots = daySlots(
      startOfDay(input.day.getTime()),
      eventType.durationMinutes,
    )
      .filter(
        (startsAt) =>
          startsAt > now &&
          !taken.some((booking) =>
            overlaps(
              { startsAt, endsAt: startsAt + length },
              {
                startsAt: booking.startsAt.getTime(),
                endsAt: booking.endsAt.getTime(),
              },
            ),
          ),
      )
      .map((startsAt) => new Date(startsAt));
    return { slots };
  },
});
