import { Activity, defineListener, DurableClock } from "@brickkit/core";
import { eq } from "drizzle-orm";
import { Duration, Effect } from "effect";
import { Email } from "../../../email";
import { eventTypes } from "../resources/event-type/event-type.table";
import { events } from "../scheduling.events";
import { database } from "../scheduling.service";
import { bookings } from "../tables/booking.table";

const DAY = 24 * 60 * 60_000;

const remind = (bookingId: string) =>
  Effect.gen(function* () {
    const db = yield* database.Database;
    const email = yield* Email;
    const [booking] = yield* db
      .select({
        status: bookings.status,
        guestEmail: bookings.guestEmail,
        startsAt: bookings.startsAt,
        title: eventTypes.title,
      })
      .from(bookings)
      .innerJoin(eventTypes, eq(bookings.eventTypeId, eventTypes.id))
      .where(eq(bookings.id, bookingId));
    if (!booking || booking.status === "cancelled") return;
    yield* email.send({
      to: booking.guestEmail,
      subject: `Reminder: ${booking.title} at ${booking.startsAt.toISOString()}`,
    });
  }).pipe(Effect.orDie);

export const sendReminder = defineListener({
  name: "send-reminder",
  on: events.bookingCreated,
  workflow: true,
  run: function* ({ payload, occurredAt }) {
    const wait = Date.parse(payload.startsAt) - DAY - Date.parse(occurredAt);
    yield* DurableClock.sleep({
      name: "until-reminder",
      duration: Duration.millis(Math.max(0, wait)),
    });
    yield* Activity.make({
      name: "send-reminder",
      execute: remind(payload.bookingId),
    });
  },
});
