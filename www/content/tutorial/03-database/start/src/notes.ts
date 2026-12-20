import { defineService } from "@brickkit/core";
import { desc } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { notes } from "./schema";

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

// Written for you: it reads the notes back from ctx.db.
export const list = notesService.action({
  name: "list",
  method: "GET",
  public: true,
  execute: function* ({ ctx }) {
    return yield* ctx.db.select().from(notes).orderBy(desc(notes.createdAt));
  },
});
