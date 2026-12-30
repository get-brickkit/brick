import { schedule } from "@brickkit/schedules";
import { lt } from "drizzle-orm";
import { Effect } from "effect";
import { notesService } from "./notes";
import { activity, notes } from "./schema";

export const recordActivity = notesService.listener({
  name: "record-activity",
  on: notesService.events.created,
  run: function* ({ payload, ctx }) {
    yield* ctx.db
      .insert(activity)
      .values({ message: `Note created: ${payload.title}` });
  },
});

// Notes expire after two seconds here, so you can watch it work.
// A real app keeps them for days and runs the schedule at night.
export const purgeOldNotes = schedule(notesService, {
  name: "purge-old-notes",
  every: "1s",
  run: function* ({ ctx }) {
    const cutoff = new Date(Date.now() - 2000);
    const deleted = yield* ctx.db
      .delete(notes)
      .where(lt(notes.createdAt, cutoff))
      .returning();
    if (deleted.length > 0)
      yield* Effect.log(`Purged ${deleted.length} old notes`);
  },
});
