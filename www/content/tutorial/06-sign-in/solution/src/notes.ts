import {
  crud,
  defineDatabase,
  defineService,
  syncSchema,
} from "@brickkit/core";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { Actor, Authenticated } from "./auth";
import { notes } from "./schema";

export const database = defineDatabase({
  sqlite: ":memory:",
  tables: { notes },
});

// Creates the tables that do not exist yet when the app starts.
export const Migrated = Layer.effectDiscard(syncSchema(database)).pipe(
  Layer.provide(database.layer),
);

export const notesService = defineService("notes", {
  database,
  middleware: [Authenticated],
});

export const note = crud(notesService, {
  name: "note",
  table: notes,
  access: {
    guard: () => Effect.void,
    scope: function* ({ operation }) {
      const actor = yield* Actor;
      if (operation === "create") return undefined;
      return eq(notes.ownerId, actor.id);
    },
  },
  fields: {
    id: { read: true },
    title: {
      read: true,
      create: true,
      update: true,
      filter: ["contains"],
      sort: true,
    },
    body: { read: true, create: true, update: true },
    ownerId: { read: true },
    createdAt: { read: true, sort: true },
  },
  hooks: {
    beforeCreate: function* ({ data }) {
      data.ownerId = (yield* Actor).id;
    },
  },
});
