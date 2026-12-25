import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import {
  sqliteTable,
  text,
} from "../../../core/node_modules/drizzle-orm/sqlite-core";

// An app that holds a timer from the moment it is imported, as a Redis client
// or a connection pool does, and has enough actions that what `brick info` and
// `brick gen openapi` print is several times a pipe's 64 KB buffer.
setInterval(() => {}, 1000);

const notes = sqliteTable("notes", { id: text("id").primaryKey() });
const service = Brick.Service("notes", {
  database: Brick.Database("notes", { tables: { notes }, sqlite: ":memory:" }),
});
for (let index = 0; index < 400; index++)
  service.action({
    name: `action${index}`,
    input: Schema.Struct({ id: Schema.String }),
    output: Schema.Struct({ id: Schema.String }),
    execute: ({ input }) => Effect.succeed({ id: input.id }),
  });

export default Brick.App({ services: [service], requestLogging: false });
