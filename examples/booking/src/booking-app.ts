import * as Brick from "@brickkit/core";
import { Layer } from "effect";
import type { Email } from "./email";
import { auditCancellation } from "./services/scheduling/listeners/audit-cancellation.listener";
import { sendReminder } from "./services/scheduling/listeners/send-reminder.listener";
import { database, scheduling } from "./services/scheduling/scheduling.service";

const migrated = Layer.effectDiscard(
  Brick.migrateDatabase(database, "./drizzle/scheduling"),
).pipe(Layer.provide(database.layer));

export const bookingApp = (email: Layer.Layer<Email>) => ({
  services: [scheduling],
  storage: Brick.Storage({ driver: Brick.memory() }),
  layer: Layer.mergeAll(migrated, email, Brick.workflowEngine(database)),
  events: { listeners: [sendReminder, auditCancellation] },
});
