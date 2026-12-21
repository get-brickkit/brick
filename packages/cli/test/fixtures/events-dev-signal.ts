import { Effect } from "effect";
import * as Brick from "@brickkit/core";
import { eventsDatabase } from "./events-factory";

const { database, seedPending } = eventsDatabase();
seedPending({
  id: "evt_signal",
  listener: "collector",
  name: "signal",
  payload: {},
});

const service = Brick.Service("dev_signal", { database });
service.listener({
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
});
export default Brick.App({
  services: [service],
  requestLogging: false,
  docs: false,
});
