import { describe, expect, it } from "bun:test";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import * as Brick from "../src";
import { messagesOf } from "./postgres";
import {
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
});
