import { Effect } from "effect";
import * as Brick from "@brickkit/core";
import { eventsDatabase } from "./events-factory";

const { database } = eventsDatabase();

const service = Brick.Service("dev_loading", { database });
service.listener({
  name: "collector",
  on: "loading",
  run: () =>
    Effect.promise(async () => {
      console.log("delivery started");
      await Bun.sleep(500);
      console.log("delivery finished");
    }),
});
const app = Brick.App({
  services: [service],
  requestLogging: false,
  docs: false,
});

// The commit starts the hub while this entry is still loading.
await app.runPromise(Brick.emitEvent("loading", {}));
await Bun.sleep(10_000);

export default app;
