import * as Brick from "@brickkit/core";
import { defineListener } from "@brickkit/core";
import { eq } from "drizzle-orm";
import { Clock, Duration, Effect, Schedule } from "effect";
import { Email } from "../../../email";
import { ReminderFailed } from "../errors";
import { eventTypes } from "../resources/event-type/event-type.table";
import { events } from "../scheduling.events";
import { database } from "../scheduling.service";
import { DAY } from "../slots";
import { bookings } from "../tables/booking.table";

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
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ReminderFailed({
          message: `Could not send the reminder for booking ${bookingId}: ${String(cause)}`,
        }),
    ),
    Effect.retry({
      schedule: Schedule.exponential("1 second"),
      times: 4,
    }),
  );

export const sendReminder = defineListener({
  name: "send-reminder",
  on: events.bookingCreated,
  workflow: true,
  run: function* ({ payload }) {
    const now = yield* Clock.currentTimeMillis;
    const wait = Date.parse(payload.startsAt) - DAY - now;
    yield* Brick.DurableClock.sleep({
      name: "until-reminder",
      duration: Duration.millis(Math.max(0, wait)),
    });
    yield* Brick.Activity.make({
      name: "send-reminder",
      error: ReminderFailed,
      execute: remind(payload.bookingId),
    });
  },
});
