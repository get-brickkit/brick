import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import * as Brick from "../src";
import { messagesOf } from "./postgres";
import {
  failsWhenNoConnectionIsFree,
  promiseDatabaseSuite,
  rejected,
  withPromiseDatabase,
} from "./promise-database-suite";

const notes = sqliteTable("notes", {
  id: text("id").primaryKey(),
  body: text("body").notNull(),
  at: integer("at", { mode: "timestamp" }).notNull(),
});
const make = () =>
  Brick.Database("notes", { sqlite: ":memory:", tables: { notes } });

promiseDatabaseSuite("SQLite", make);

describe("Brick.PromiseDatabase on SQLite only", () => {
  it("starts a transaction with the behavior it is given", () =>
    withPromiseDatabase(make(), async ({ promised }) => {
      const begin = (behavior: string) =>
        promised.transaction((tx: any) => tx.all("select 1 as one"), {
          behavior,
        });
      expect(await begin("exclusive")).toEqual([{ one: 1 }]);
      expect(messagesOf(await rejected(begin("nonsense")))).toContain(
        "syntax error",
      );
    }));

  it(
    "fails instead of waiting for the transaction around it",
    () => withPromiseDatabase(make(), failsWhenNoConnectionIsFree),
    30_000,
  );

  it("says how many rows a write changed, in a transaction and outside", () =>
    withPromiseDatabase(make(), async ({ promised, notes }) => {
      const at = new Date(0);
      const writes = async (db: any) => [
        await db.insert(notes).values([
          { id: "a", body: "", at },
          { id: "b", body: "", at },
        ]),
        await db.update(notes).set({ body: "new" }),
        await db.update(notes).set({ body: "new" }).where(eq(notes.id, "none")),
        await db.delete(notes),
      ];
      const expected = [2, 2, 0, 2].map((changes) => ({
        changes,
        lastInsertRowid: 2,
      }));
      expect(await writes(promised)).toEqual(expected);
      expect(await promised.transaction(writes)).toEqual(expected);
    }));

  it("counts each write's own rows when several run at once", () =>
    withPromiseDatabase(make(), async ({ promised, notes }) => {
      const sizes = Array.from({ length: 20 }, (_, i) => i + 1);
      const results = await Promise.all(
        sizes.map((size) =>
          promised.insert(notes).values(
            Array.from({ length: size }, (_, i) => ({
              id: `${size}-${i}`,
              body: "",
              at: new Date(0),
            })),
          ),
        ),
      );
      expect(results.map(({ changes }) => changes)).toEqual(sizes);
    }));
});
