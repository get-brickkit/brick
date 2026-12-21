import { notesService } from "./notes";
import { activity } from "./schema";

export const recordActivity = notesService.listener({
  name: "record-activity",
  on: notesService.events.created,
  run: function* ({ payload, ctx }) {
    yield* ctx.db
      .insert(activity)
      .values({ message: `Note created: ${payload.title}` });
  },
});

// Define the purge-old-notes schedule here.
