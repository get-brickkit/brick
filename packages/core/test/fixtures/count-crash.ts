// A process that claims the due deliveries of a rate-limited listener and hangs
// while it counts them, for the test to kill: `bun count-crash.ts <sqlite file>`.
import { Effect, Layer, ManagedRuntime } from "effect";
import * as Brick from "../../src";
import { createEvents } from "../../src/events/hub";
import { makeListener } from "../../src/events/listener";
import { AppStorage } from "../../src/storage";

const database = Brick.Database("main", {
  sqlite: process.argv[2]!,
  tables: { outbox: Brick.outboxTable("sqlite") },
});
const events = createEvents(
  {
    listeners: [
      makeListener({
        name: "paced",
        on: "item.create",
        maxAttempts: 1,
        rateLimit: { max: 5, windowMs: 1000 },
        run: () => Effect.void,
      }),
    ],
    dispatch: { timer: false },
  },
  [Brick.Service("events_count_crash", { database })],
);
const storage = Brick.Storage({
  driver: {
    ...Brick.memory(),
    increment: () => {
      console.log("counting");
      return new Promise(() => {});
    },
  },
});
const runtime = ManagedRuntime.make(
  events.layer.pipe(
    Layer.provideMerge(
      Layer.merge(database.layer, Layer.succeed(AppStorage)(storage)),
    ),
  ),
);
await events.bind(runtime).drain();
