import { defineListener, defineSchedule } from "@brickkit/core";
import { lt } from "drizzle-orm";
import { Effect } from "effect";
import { database, notesService } from "./notes";
import { activity, notes } from "./schema";

export const recordActivity = defineListener({
  name: "record-activity",
  on: notesService.events.created,
  run: function* ({ payload }) {
    const db = yield* database.Database;
    yield* db
      .insert(activity)
      .values({ message: `Note created: ${payload.title}` });
  },
});

// Notes expire after two seconds here, so you can watch it work.
// A real app keeps them for days and runs the schedule at night.
export const purgeOldNotes = defineSchedule({
  name: "purge-old-notes",
  every: "1s",
  run: function* () {
    const db = yield* database.Database;
    const cutoff = new Date(Date.now() - 2000);
    const deleted = yield* db
      .delete(notes)
      .where(lt(notes.createdAt, cutoff))
      .returning();
    if (deleted.length > 0)
      yield* Effect.log(`Purged ${deleted.length} old notes`);
  },
});
