import { Effect } from "effect";
import * as Brick from "@brickkit/core";
import { defineListener } from "@brickkit/core";
import { eventsDatabase } from "./events-factory";

const { database, seedPending } = eventsDatabase();
seedPending({
  id: "evt_signal",
  listener: "collector",
  name: "signal",
  payload: {},
});

export default Brick.App({
  services: [Brick.Service("dev_signal", { database })],
  events: {
    listeners: [
      defineListener({
        name: "collector",
        on: "signal",
        run: () =>
          Effect.promise(async () => {
            console.log(`delivery started ${process.pid}`);
            if (process.env.BRICK_TEST_DELIVERY_MS === "never")
              await new Promise<void>(() => {});
            else await Bun.sleep(Number(process.env.BRICK_TEST_DELIVERY_MS));
            console.log("delivery finished");
          }),
      }),
    ],
  },
  requestLogging: false,
  docs: false,
});
