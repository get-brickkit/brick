import { expect, it, spyOn } from "bun:test";
import { sql } from "drizzle-orm";
import { pgTable, text as pgText } from "drizzle-orm/pg-core";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Schema } from "effect";
import * as Brick from "../src";
import { defineResource } from "../src";

const pages = sqliteTable("pages", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  title: text("title"),
  createdAt: integer("created_at").notNull(),
});

it("creates the owner, sort and composite indexes, again without harm", async () => {
  const database = Brick.Database("main", {
    tables: { pages },
    sqlite: ":memory:",
  });
  const indexes = await Effect.runPromise(
    Effect.gen(function* () {
      const db: any = yield* database.Database;
      yield* db.run(
        sql`create table pages (id text primary key, user_id text not null, title text, created_at integer not null)`,
      );
      const options = { ownerField: "userId", sortFields: ["createdAt"] };
      yield* Brick.ensureResourceIndexes(db, pages, options);
      yield* Brick.ensureResourceIndexes(db, pages, options);
      const rows: { name: string }[] = yield* db.all(
        sql`select name from sqlite_master where type = 'index' and name like 'idx_%' order by name`,
      );
      return rows.map((row) => row.name);
    }).pipe(Effect.provide(database.layer)) as Effect.Effect<string[]>,
  );
  expect(indexes).toEqual([
    "idx_pages_created_at",
    "idx_pages_user_id",
    "idx_pages_user_id_created_at",
  ]);
});

it("skips fields the table has no column for, and does nothing without a database", async () => {
  const database = Brick.Database("main", {
    tables: { pages },
    sqlite: ":memory:",
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      const db: any = yield* database.Database;
      yield* Brick.ensureResourceIndexes(db, pages, {
        ownerField: "nobody",
        sortFields: ["nothing"],
      });
      yield* Brick.ensureResourceIndexes(undefined, pages);
      const rows: unknown[] = yield* db.all(
        sql`select name from sqlite_master where type = 'index' and name like 'idx_%'`,
      );
      expect(rows).toEqual([]);
    }).pipe(Effect.provide(database.layer)) as Effect.Effect<void>,
  );
});

it("creates Postgres indexes one after another, the extension first, and warns on a failure", async () => {
  const table = pgTable("pages", {
    id: pgText("id").primaryKey(),
    title: pgText("title"),
    createdAt: pgText("created_at"),
  });
  const ran: string[] = [];
  let running = 0;
  const db = {
    execute(query: any) {
      return Effect.gen(function* () {
        expect(++running).toBe(1);
        yield* Effect.sleep(1);
        running--;
        const text = query.queryChunks
          .map((chunk: any) => chunk.value)
          .join("");
        if (text.includes("created_at"))
          return yield* Effect.fail(new Error("read-only"));
        ran.push(text);
      });
    },
  };
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await Effect.runPromise(
      Brick.ensureResourceIndexes(db, table, {
        sortFields: ["createdAt"],
        searchFields: ["title"],
      }),
    );
    expect(ran[0]).toBe("CREATE EXTENSION IF NOT EXISTS pg_trgm;");
    expect(ran.at(-1)).toContain("gin_trgm_ops");
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
  }
});

it("hasSensitive finds a marked value anywhere in a schema", () => {
  expect(Brick.hasSensitive(Schema.String)).toBe(false);
  expect(Brick.hasSensitive(Brick.Sensitive(Schema.String))).toBe(true);
  expect(
    Brick.hasSensitive(
      Schema.Struct({ a: Schema.Array(Brick.Sensitive(Schema.String)) }),
    ),
  ).toBe(true);
  expect(Brick.hasSensitive(Schema.Struct({ a: Schema.String }))).toBe(false);
  expect(Brick.hasSensitive(undefined)).toBe(false);
});

it("defineResource is what service.resource calls", () => {
  const service = Brick.Service("declared");
  const resource = defineResource(service, { name: "page", table: pages });
  expect(resource.idField).toBe("id");
  expect(resource.serviceName).toBe("declared");
  // It does not register the resource: the service does.
  expect(service.getResource("page")).toBeUndefined();
  expect(() => defineResource(service, { name: "a/b", table: pages })).toThrow(
    "Invalid resource name",
  );
});
