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
  services: [defineService("dev_loading", { database })],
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
await app.runPromise(
  Effect.flatMap(database.Database, (db) => emitEvent({ db }, "loading", {})),
);
await Bun.sleep(10_000);

export default app;
