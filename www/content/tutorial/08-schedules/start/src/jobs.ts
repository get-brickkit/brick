import { defineListener } from "@brickkit/core";
import { database, notesService } from "./notes";
import { activity } from "./schema";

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

// Define the purge-old-notes schedule here.
