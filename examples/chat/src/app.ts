import { brick, migrateDatabase } from "@brickkit/core";
import { Layer } from "effect";
import { options } from "./options";
import { database } from "./services/chat/chat.service";

const migrated = Layer.effectDiscard(
  migrateDatabase(database, "./drizzle/chat"),
).pipe(Layer.provide(database.layer));

export default brick({ ...options, layer: migrated });
