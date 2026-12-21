import * as Brick from "@brickkit/core";
import { Layer } from "effect";
import "../_brick/services.gen";
import { ConsoleEmail } from "./email";
import { billing, Migrated } from "./services/billing/billing.service";
import { sendDunningEmail } from "./services/billing/listeners/send-dunning-email.listener";

export default Brick.App({
  services: [billing],
  layer: Layer.merge(Migrated, ConsoleEmail),
  storage: Brick.Storage({
    driver: process.env.REDIS_URL ? Brick.redis() : Brick.memory(),
  }),
  events: { listeners: [sendDunningEmail] },
});
