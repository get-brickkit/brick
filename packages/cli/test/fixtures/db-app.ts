import {
  brick,
  defineDatabase,
  definePlugin,
  defineService,
  outboxTable,
} from "@brickkit/effect";
import {
  pgTable,
  text as pgText,
} from "../../../effect/node_modules/drizzle-orm/pg-core";
import {
  sqliteTable,
  text as sqliteText,
} from "../../../effect/node_modules/drizzle-orm/sqlite-core";

// `brick db` fixture: Postgres when BRICK_DB_URL is set, else a SQLite file.
// BRICK_DB_V2 adds a column, for a second migration. BRICK_DB_NAME names the
// database (the folder of its migrations). BRICK_DB_BILLING adds a second
// SQLite database at that path.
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
const outbox = url ? outboxTable("postgres") : outboxTable("sqlite");

const audit = definePlugin({
  name: "@acme/brick-audit",
  tables: ({ table, text }) => ({
    log: table("log", { id: text("id").primaryKey() }),
  }),
  resource: () => ({}),
});

const name = process.env.BRICK_DB_NAME;
const tables = { notes, outbox };
const database = url
  ? defineDatabase({ postgres: url, tables, ...(name && { name }) })
  : defineDatabase({
      sqlite: process.env.BRICK_DB_FILE ?? ":memory:",
      tables,
      ...(name && { name }),
    });

const service = defineService("notes", { database: database as any });
service.resource({ name: "tag", table: tags, id: tags.id }).use(audit());

const billingFile = process.env.BRICK_DB_BILLING;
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

export default brick({
  services: [service, ...billing],
  requestLogging: false,
});
