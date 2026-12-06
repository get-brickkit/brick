import { Effect, Schema } from "effect";
import { brick, defineDatabase, defineService } from "@brickkit/effect";
import {
  sqliteTable,
  text,
} from "../../../effect/node_modules/drizzle-orm/sqlite-core";

// An app for `brick info` and `brick gen openapi`: a service with a database,
// a route with a path parameter, a PATCH and a raw endpoint, under a title and
// version of its own.
const pages = sqliteTable("info_pages", {
  slug: text("slug").primaryKey(),
  title: text("title").notNull(),
});

const service = defineService("pages", {
  database: defineDatabase({ tables: { pages }, sqlite: ":memory:" }),
});

service.action({
  name: "get_public_page",
  method: "GET",
  path: "/public/:slug",
  input: Schema.Struct({ slug: Schema.String.check(Schema.isMinLength(2)) }),
  output: Schema.Struct({ slug: Schema.String }),
  execute: ({ input }) => Effect.succeed({ slug: input.slug }),
});
service.action({
  name: "page.update",
  method: "PATCH",
  path: "/page/:id",
  input: Schema.Struct({ id: Schema.String, title: Schema.String }),
  output: Schema.Struct({ id: Schema.String }),
  execute: ({ input }) => Effect.succeed({ id: input.id }),
});

const app = brick({
  services: [service],
  prefix: "/v1",
  title: "Compiled app",
  version: "3.2.1",
  requestLogging: false,
});
app.endpoint({
  method: "GET",
  path: "/raw",
  handler: () => Effect.succeed({ raw: true }),
});
export default app;
