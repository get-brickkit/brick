import * as Brick from "@brickkit/core";
import { and, eq, gt, lt } from "drizzle-orm";
import { Clock, Schema } from "effect";
import { CalendarDay } from "../booking.schema";
import { eventTypes } from "../resources/event-type/event-type.table";
import { scheduling } from "../scheduling.service";
import { DAY, daySlots, MINUTE, overlaps } from "../slots";
import { bookings } from "../tables/booking.table";

export const availability = scheduling.action({
  name: "availability",
  method: "GET",
  input: Schema.Struct({ eventTypeId: Schema.String, day: CalendarDay }),
  output: Schema.Struct({ slots: Schema.Array(Schema.Date) }),
  rateLimit: [{ per: "ip", max: 120, windowMs: MINUTE }],
  public: true,
  execute: function* ({ input, ctx }) {
    const [eventType] = yield* ctx.db
      .select()
      .from(eventTypes)
      .where(eq(eventTypes.id, input.eventTypeId))
      .limit(1);
    if (!eventType)
      return yield* new Brick.NotFound({ message: "No such event type" });

    const midnight = Date.parse(`${input.day}T00:00:00Z`);
    const taken = yield* ctx.db
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.hostId, eventType.hostId),
          eq(bookings.status, "confirmed"),
          gt(bookings.endsAt, new Date(midnight)),
          lt(bookings.startsAt, new Date(midnight + DAY)),
        ),
      );
    const now = yield* Clock.currentTimeMillis;
    const length = eventType.durationMinutes * MINUTE;
    const slots = daySlots(midnight, eventType.durationMinutes)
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
