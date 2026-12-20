import {
  crud,
  defineDatabase,
  defineService,
  emitEvent,
  syncSchema,
} from "@brickkit/core";
import { eq } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";
import { Actor, Authenticated } from "./auth";
import { activity, notes, outbox, schedules } from "./schema";

export const database = defineDatabase({
  sqlite: ":memory:",
  tables: { notes, activity, outbox, schedules },
});

// Creates the tables that do not exist yet when the app starts.
export const Migrated = Layer.effectDiscard(syncSchema(database)).pipe(
  Layer.provide(database.layer),
);

export const notesService = defineService("notes", {
  database,
  middleware: [Authenticated],
  events: {
    created: Schema.Struct({ id: Schema.String, title: Schema.String }),
  },
});

export const feed = notesService.action({
  name: "feed",
  method: "GET",
  description: "What the listeners recorded, oldest first.",
  output: Schema.Array(
    Schema.Struct({
      id: Schema.Number,
      message: Schema.String.annotate({ description: "What happened." }),
    }),
  ),
  execute: function* ({ ctx }) {
    return yield* ctx.db.select().from(activity);
  },
});

export const note = crud(notesService, {
  name: "note",
  table: notes,
  rateLimit: { create: { per: "actor", max: 3, windowMs: 60_000 } },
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
    afterCreate: ({ row }) =>
      emitEvent(notesService.events.created, {
        id: String(row.id),
        title: String(row.title),
      }),
  },
});
