import { Effect } from "effect";
import * as Brick from "@brickkit/core";
import { defineListener } from "@brickkit/core";
import { eventsDatabase } from "./events-factory";

const { database } = eventsDatabase();

const app = Brick.App({
  services: [Brick.Service("dev_loading", { database })],
  events: {
    listeners: [
      defineListener({
        name: "collector",
        on: "loading",
        run: () =>
          Effect.promise(async () => {
            console.log("delivery started");
            await Bun.sleep(500);
            console.log("delivery finished");
          }),
      }),
    ],
  },
  requestLogging: false,
  docs: false,
});

// The commit starts the hub while this entry is still loading.
await app.runPromise(Brick.emitEvent("loading", {}));
await Bun.sleep(10_000);

export default app;
