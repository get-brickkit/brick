import {
  type ClientIp,
  defineStorage,
  memory,
  syncSchema,
  workflowEngine,
} from "@brickkit/core";
import { Layer } from "effect";
import type { Email } from "./email";
import { auditCancellation } from "./services/scheduling/listeners/audit-cancellation.listener";
import { sendReminder } from "./services/scheduling/listeners/send-reminder.listener";
import { database, scheduling } from "./services/scheduling/scheduling.service";

const migrated = Layer.effectDiscard(syncSchema(database)).pipe(
  Layer.provide(database.layer),
);

const clientIp: ClientIp = ({ request, peer }) =>
  request.headers.get("x-real-ip") ?? peer;

export const bookingApp = (email: Layer.Layer<Email>) => ({
  services: [scheduling],
  storage: defineStorage({ driver: memory() }),
  clientIp,
  layer: Layer.mergeAll(migrated, email, workflowEngine(database)),
  events: { listeners: [sendReminder, auditCancellation] },
});
