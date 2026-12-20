import { defineService } from "@brickkit/core";
import { Effect, Schema } from "effect";

export const notesService = defineService("notes");

export const create = notesService.action({
  name: "create",
  public: true,
  input: Schema.Struct({
    title: Schema.String.check(Schema.isMinLength(1)),
    body: Schema.String,
  }),
  execute: ({ input }) =>
    Effect.succeed({
      id: crypto.randomUUID(),
      title: input.title,
      body: input.body,
    }),
});
