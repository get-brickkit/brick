import { brick, defineStorage, memory, migrateDatabase } from "@brickkit/core";
import { Layer } from "effect";
import "../_brick/services.gen";
import { logCompleted } from "./services/todos/listeners/log-completed.listener";
import { database, todosService } from "./services/todos/todos.service";

// Applies the migrations in drizzle/main when the app starts.
const Migrated = Layer.effectDiscard(
  migrateDatabase(database, "drizzle/main"),
).pipe(Layer.provide(database.layer));

// Tests build the same app with TestApp.layer(appOptions).
export const appOptions = {
  services: [todosService],
  layer: Migrated,
  // Counts the rate limits. Use redis() when several processes serve the app.
  storage: defineStorage({ driver: memory() }),
  events: { listeners: [logCompleted] },
};

export default brick(appOptions);
