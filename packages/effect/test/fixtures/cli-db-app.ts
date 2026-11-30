import { pgTable, text as pgText } from "drizzle-orm/pg-core";
import { sqliteTable, text as sqliteText } from "drizzle-orm/sqlite-core";
import { brick, defineDatabase, defineService, outboxTable } from "../../src";

// `brick db` fixture, as the CLI's classic one: Postgres when BRICK_DB_URL is
// set, else a SQLite file. BRICK_DB_V2 adds a column, for a second migration.
// BRICK_DB_NAME names the database (the folder of its migrations).
const url = process.env.BRICK_DB_URL;
const table = (url ? pgTable : sqliteTable) as typeof sqliteTable;
const text = (url ? pgText : sqliteText) as typeof sqliteText;

const notes = table("notes", {
  id: text("id").primaryKey(),
  body: text("body").notNull(),
  ...(process.env.BRICK_DB_V2 ? { title: text("title") } : {}),
});
// A resource table not passed to defineDatabase.
const tags = table("tags", { id: text("id").primaryKey() });

const name = process.env.BRICK_DB_NAME;
const tables = {
  notes,
  outbox: url ? outboxTable("postgres") : outboxTable("sqlite"),
};
const database = url
  ? defineDatabase({ postgres: url, tables, ...(name && { name }) })
  : defineDatabase({
      sqlite: process.env.BRICK_DB_FILE ?? ":memory:",
      tables,
      ...(name && { name }),
    });

const service = defineService("notes", { database: database as any });
service.resource({ name: "tag", table: tags, id: tags.id });

export default brick({ services: [service], requestLogging: false });
