import { defineDatabase, defineService, syncSchema } from "@brickkit/core";
import { desc } from "drizzle-orm";
import { Layer, Schema } from "effect";
import { notes } from "./schema";

export const database = defineDatabase({
  sqlite: ":memory:",
  tables: { notes },
});

// Creates the tables that do not exist yet when the app starts.
export const Migrated = Layer.effectDiscard(syncSchema(database)).pipe(
  Layer.provide(database.layer),
);

export const notesService = defineService("notes", { database });

export const create = notesService.action({
  name: "create",
  public: true,
  input: Schema.Struct({
    title: Schema.String.check(Schema.isMinLength(1)),
    body: Schema.String,
  }),
  execute: function* ({ input, ctx }) {
    const [note] = yield* ctx.db.insert(notes).values(input).returning();
    return note!;
  },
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
