import { defineSchedule } from "@brickkit/core";
import { inArray, lt } from "drizzle-orm";
import { Clock, Effect } from "effect";
import { retentionDays } from "../../../secrets";
import { database } from "../chat.service";
import { messages } from "../tables/messages.table";

const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH_SIZE = 1000;

export const pruneMessages = defineSchedule({
  name: "prune-messages",
  every: "1h",
  run: function* () {
    const db = yield* database.Database;
    const now = yield* Clock.currentTimeMillis;
    const expired = lt(
      messages.postedAt,
      now - retentionDays.require() * DAY_MS,
    );
    let total = 0;
    for (;;) {
      const deleted = yield* db
        .delete(messages)
        .where(
          inArray(
            messages.id,
            db
              .select({ id: messages.id })
              .from(messages)
              .where(expired)
              .limit(BATCH_SIZE),
          ),
        )
        .returning({ id: messages.id });
      total += deleted.length;
      if (deleted.length < BATCH_SIZE) break;
    }
    yield* Effect.log(`Pruned ${total} messages`);
  },
});
