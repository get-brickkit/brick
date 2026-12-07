import { defineSchedule } from "@brickkit/core";
import { lt } from "drizzle-orm";
import { Clock, Effect } from "effect";
import { retentionDays } from "../../../secrets";
import { database } from "../chat.service";
import { messages } from "../tables/messages.table";

const DAY_MS = 24 * 60 * 60 * 1000;

export const pruneMessages = defineSchedule({
  name: "prune-messages",
  every: "1h",
  run: function* () {
    const db = yield* database.Database;
    const now = yield* Clock.currentTimeMillis;
    const cutoff = now - retentionDays.require() * DAY_MS;
    const deleted = yield* db
      .delete(messages)
      .where(lt(messages.postedAt, cutoff))
      .returning({ id: messages.id });
    yield* Effect.log(`Pruned ${deleted.length} messages`);
  },
});
