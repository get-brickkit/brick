import { beforeEach, expect, it } from "bun:test";
import {
  brick,
  crud,
  defineDatabase,
  defineService,
  resetGlobalRegistry,
} from "@brickkit/effect";
import { createBrickClient } from "@brickkit/core/client";
import { Effect, Layer } from "effect";
// The Effect package builds its tables with drizzle 1.0.
import { sql } from "../../effect/node_modules/drizzle-orm";
import {
  sqliteTable,
  text,
} from "../../effect/node_modules/drizzle-orm/sqlite-core";
import { generateClientContract } from "../src/client-contract";

beforeEach(resetGlobalRegistry);

it("uses generated metadata for CRUD routes, namespaced calls and disabled exposure", async () => {
  const table = sqliteTable("client_notes", {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
  });
  const database = defineDatabase({ tables: { table }, sqlite: ":memory:" });
  const service = defineService("notes", { database });
  const note = crud(service, {
    name: "note",
    table,
    access: "public",
    fields: {
      id: { read: true, create: true },
      title: { read: true, create: true, update: true },
    },
    routes: { count: false, list: { path: "/search" } },
  });
  const migrate = Layer.effectDiscard(
    Effect.flatMap(database.Database, (db) =>
      db.run(
        sql.raw(
          "create table client_notes (id text primary key, title text not null)",
        ),
      ),
    ),
  ).pipe(Layer.provide(database.layer));
  const app = brick({
    services: [service],
    prefix: "/v2",
    layer: migrate,
    requestLogging: false,
  });
  const source = generateClientContract(app);
  const serialized = source.match(/JSON\.parse\((".*")\);/)![1]!;
  const contract = JSON.parse(JSON.parse(serialized));
  const api = createBrickClient({
    baseUrl: "http://localhost",
    contract,
    fetch: ((url: any, options: any) =>
      app.handle(new Request(url, options))) as typeof fetch,
  });
  try {
    expect(contract.notes.note.list.config).toEqual({
      method: "POST",
      path: "/v2/notes/note/search",
    });
    expect(contract.notes.note.count).toBeUndefined();
    expect(await api.notes.note.create({ id: "one", title: "Hello" })).toEqual({
      id: "one",
      title: "Hello",
    });
    expect((await api.notes.note.list({})).items).toEqual([
      { id: "one", title: "Hello" },
    ]);
    expect(
      await api.notes.note.update({ id: "one", data: { title: "Edited" } }),
    ).toEqual({ id: "one", title: "Edited" });
    // The action is still there for code, and has no route.
    expect(await app.runPromise(note.count.run({}))).toEqual({ count: 1 });
    expect(await api.notes.note.delete({ id: "one" })).toEqual({
      success: true,
    });
  } finally {
    await app.stop();
  }
});
