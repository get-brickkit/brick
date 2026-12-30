import * as Brick from "@brickkit/core";
import { Layer } from "effect";
import { workflowEngine } from "@brickkit/workflows";
import type { Email } from "./email";
import { adminKey } from "./secrets";
import { database, scheduling } from "./services/scheduling/scheduling.service";

const migrated = Layer.effectDiscard(
  Brick.migrateDatabase(database, "./drizzle/scheduling"),
).pipe(Layer.provide(database.layer));

export const bookingApp = (email: Layer.Layer<Email>) => ({
  services: [scheduling],
  config: { adminKey },
  storage: Brick.Storage({ driver: Brick.memory() }),
  layer: Layer.mergeAll(migrated, email, workflowEngine(database)),
});
