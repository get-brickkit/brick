import { defineListener } from "@brickkit/core";
import { events } from "../scheduling.events";
import { database } from "../scheduling.service";
import { auditLines } from "../tables/audit-line.table";

export const auditCancellation = defineListener({
  name: "audit-cancellation",
  on: events.bookingCancelled,
  run: function* ({ payload, deliveryId }) {
    const db = yield* database.Database;
    yield* db
      .insert(auditLines)
      .values({
        id: deliveryId,
        line: `Booking ${payload.bookingId} for ${payload.startsAt} was cancelled`,
      })
      .onConflictDoNothing();
  },
});
