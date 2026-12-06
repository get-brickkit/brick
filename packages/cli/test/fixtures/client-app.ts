import { Effect, Schema } from "effect";
import { brick, defineService } from "@brickkit/effect";

class Missing extends Schema.TaggedError<Missing>()(
  "Missing",
  { message: Schema.String },
  { httpApiStatus: 404 },
) {}

export const records = defineService("records");
records.tool({
  name: "get_value",
  http: true,
  path: "/:doctype/value",
  method: "POST",
  input: Schema.Struct({
    doctype: Schema.Literal("CRMDeal"),
    fields: Schema.Array(Schema.String),
  }),
  output: Schema.String,
  errors: [Missing],
  execute: ({ input }) =>
    Effect.succeed(`${input.doctype}:${input.fields.join(",")}`),
});
records.tool({
  name: "search",
  http: true,
  method: "POST",
  input: Schema.Struct({
    term: Schema.String,
    limit: Schema.optional(Schema.Number),
    filters: Schema.optional(Schema.Json),
  }),
  output: Schema.Array(Schema.String),
  execute: ({ input }) => Effect.succeed([input.term]),
});
records.tool({
  name: "private_tool",
  execute: () => Effect.succeed("__backend_only__"),
});

export const users = defineService("users");
users.tool({
  name: "profile.get",
  http: true,
  path: "/:id",
  method: "GET",
  input: Schema.Struct({
    id: Schema.String,
    details: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({
    id: Schema.String,
    roles: Schema.Array(Schema.Literals(["admin", "member"])),
  }),
  execute: ({ input }) =>
    Effect.succeed({ id: input.id, roles: ["member" as const] }),
});
users.tool({
  name: "update",
  http: true,
  path: "/update",
  method: "PATCH",
  input: Schema.Struct({ id: Schema.String, name: Schema.String }),
  output: Schema.Boolean,
  execute: () => Effect.succeed(true),
});

const unselected = defineService("unselected");
unselected.action({
  name: "hidden",
  execute: () => Effect.succeed("__unselected__"),
});
export default brick({
  services: [records, users],
  prefix: "/v2",
  requestLogging: false,
});
