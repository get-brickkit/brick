import * as Brick from "@brickkit/core";
import { Layer } from "effect";
import { notes } from "./schema";

export const database = Brick.Database("notes", {
  sqlite: ":memory:",
  tables: { notes },
});

// Creates the tables that do not exist yet when the app starts.
export const Migrated = Layer.effectDiscard(Brick.syncSchema(database)).pipe(
  Layer.provide(database.layer),
);

export const notesService = Brick.Service("notes", { database });

export const note = Brick.crud(notesService, {
  name: "note",
  table: notes,
  // Replace "public" with a guard and a scope.
  access: "public",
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
    createdAt: { read: true, sort: true },
  },
});
