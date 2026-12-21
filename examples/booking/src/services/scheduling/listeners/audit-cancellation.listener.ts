import { scheduling } from "../scheduling.service";
import { auditLines } from "../tables/audit-line.table";

export const auditCancellation = scheduling.listener({
  name: "audit-cancellation",
  on: scheduling.events.bookingCancelled,
  run: function* ({ payload, deliveryId, ctx }) {
    yield* ctx.db
      .insert(auditLines)
      .values({
        id: deliveryId,
        line: `Booking ${payload.bookingId} for ${payload.startsAt} was cancelled`,
      })
      .onConflictDoNothing();
  },
});
