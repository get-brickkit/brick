import { brick, defineStorage, memory, redis } from "@brickkit/core";
import { Layer } from "effect";
import "../_brick/services.gen";
import { ConsoleEmail } from "./email";
import { billing, Migrated } from "./services/billing/billing.service";
import { sendDunningEmail } from "./services/billing/listeners/send-dunning-email.listener";

export default brick({
  services: [billing],
  layer: Layer.merge(Migrated, ConsoleEmail),
  storage: defineStorage({
    driver: process.env.REDIS_URL ? redis() : memory(),
  }),
  events: { listeners: [sendDunningEmail] },
});
