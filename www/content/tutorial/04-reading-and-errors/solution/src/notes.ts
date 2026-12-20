import {
  defineDatabase,
  defineService,
  NotFound,
  syncSchema,
} from "@brickkit/core";
import { desc, eq } from "drizzle-orm";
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

export const list = notesService.action({
  name: "list",
  method: "GET",
  public: true,
  execute: function* ({ ctx }) {
    return yield* ctx.db.select().from(notes).orderBy(desc(notes.createdAt));
  },
});

export const get = notesService.action({
  name: "get",
  method: "GET",
  public: true,
  input: Schema.Struct({ id: Schema.String }),
  execute: function* ({ input, ctx }) {
    const [note] = yield* ctx.db
      .select()
      .from(notes)
      .where(eq(notes.id, input.id));
    if (!note) return yield* new NotFound({ message: "No such note" });
    return note;
  },
});
