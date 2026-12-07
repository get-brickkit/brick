import {
  brick,
  defineDatabase,
  definePlugin,
  defineService,
  migrateDatabase,
  outboxTable,
} from "@brickkit/core";
import { Layer } from "effect";
import {
  pgTable,
  text as pgText,
} from "../../../core/node_modules/drizzle-orm/pg-core";
import {
  sqliteTable,
  text as sqliteText,
} from "../../../core/node_modules/drizzle-orm/sqlite-core";

// `brick db` fixture: Postgres when BRICK_DB_URL is set, else a SQLite file.
// BRICK_DB_V2 adds a column, for a second migration. BRICK_DB_NAME names the
// database (the folder of its migrations). BRICK_DB_BILLING adds a second
// SQLite database at that path. BRICK_DB_MIGRATIONS makes the app apply that
// folder with `migrateDatabase` when it starts. BRICK_DB_CHILDREN (SQLite) adds
// tables whose rows reference notes; BRICK_DB_REBUILD then drops NOT NULL from
// notes.body, which drizzle-kit writes as a rebuild of the table. The CLI loads the default export, built from
// the process env; the test builds the app from an env of its own in-process.
export function dbApp(env: Record<string, string | undefined>) {
  const url = env.BRICK_DB_URL;
  const table = (url ? pgTable : sqliteTable) as typeof sqliteTable;
  const text = (url ? pgText : sqliteText) as typeof sqliteText;

  const notes = table("notes", {
    id: text("id").primaryKey(),
    body: env.BRICK_DB_REBUILD ? text("body") : text("body").notNull(),
    ...(env.BRICK_DB_V2 ? { title: text("title") } : {}),
  });
  // A resource table not passed to defineDatabase.
  const tags = table("tags", { id: text("id").primaryKey() });
  const outbox = url ? outboxTable("postgres") : outboxTable("sqlite");

  const audit = definePlugin({
    name: "@acme/brick-audit",
    tables: ({ table, text }) => ({
      log: table("log", { id: text("id").primaryKey() }),
    }),
    resource: () => ({}),
  });

  const child = (name: string, onDelete?: "cascade" | "set null") =>
    sqliteTable(name, {
      id: sqliteText("id").primaryKey(),
      noteId: sqliteText("note_id").references(() => notes.id, { onDelete }),
    });
  const children = env.BRICK_DB_CHILDREN
    ? {
        comments: child("comments", "cascade"),
        pins: child("pins", "set null"),
        links: child("links"),
      }
    : {};

  const name = env.BRICK_DB_NAME;
  const tables = { notes, outbox, ...children };
  const database = url
    ? defineDatabase({ postgres: url, tables, ...(name && { name }) })
    : defineDatabase({
        sqlite: env.BRICK_DB_FILE ?? ":memory:",
        tables,
        ...(name && { name }),
      });

  const service = defineService("notes", { database: database as any });
  service.resource({ name: "tag", table: tags, id: tags.id }).use(audit());

  const billingFile = env.BRICK_DB_BILLING;
  const billing = billingFile
    ? [
        defineService("billing", {
          database: defineDatabase({
            name: "billing",
            sqlite: billingFile,
            tables: {
              invoices: sqliteTable("invoices", {
                id: sqliteText("id").primaryKey(),
              }),
            },
          }),
        }),
      ]
    : [];

  const migrations = env.BRICK_DB_MIGRATIONS;
  return brick({
    services: [service, ...billing],
    requestLogging: false,
    ...(migrations && {
      layer: Layer.effectDiscard(migrateDatabase(database, migrations)).pipe(
        Layer.provide(database.layer),
      ),
    }),
  });
}

export default dbApp(process.env);
