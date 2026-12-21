import { Effect } from "effect";
import * as Brick from "@brickkit/core";
import { defineListener } from "@brickkit/core";
import { eventsDatabase } from "./events-factory";

const { database } = eventsDatabase();

const app = Brick.App({
  services: [Brick.Service("dev_failing_stop", { database })],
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
await app.runPromise(Brick.emitEvent("failing", {}));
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
