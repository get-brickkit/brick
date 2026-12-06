import { Effect } from "effect";
import {
  brick,
  defineListener,
  defineService,
  emitEvent,
} from "@brickkit/effect";
import { eventsDatabase } from "./events-factory";

const { database } = eventsDatabase();

const app = brick({
  services: [defineService("dev_failing_stop", { database })],
  events: {
    listeners: [
      defineListener({
        name: "collector",
        on: "failing",
        run: () => Effect.void,
      }),
    ],
  },
  requestLogging: false,
  docs: false,
});

// The commit starts the hub while this entry is still loading, as in
// events-dev-loading, and a hub that cannot stop joins it.
await app.runPromise(
  Effect.flatMap(database.Database, (db) => emitEvent({ db }, "failing", {})),
);
(
  (globalThis as Record<symbol, unknown>)[
    Symbol.for("brickkit.events.started")
  ] as Set<{ stop(): Promise<void> }>
).add({
  stop: async () => {
    throw new Error("close failed");
  },
});
console.log("entry loading");
await Bun.sleep(10_000);

export default app;
