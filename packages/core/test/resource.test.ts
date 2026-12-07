import { describe, expect, it } from "bun:test";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import {
  defineDatabase,
  defineResourcePlugin,
  defineService,
  type ResourcePluginContext,
} from "../src";

const rows = sqliteTable("generic_rows", {
  key: text("key").primaryKey(),
  label: text("label"),
});

describe("resource declarations", () => {
  it("declares identity without adding actions", () => {
    const database = defineDatabase({ tables: { rows }, sqlite: ":memory:" });
    const service = defineService("declarations", { database });
    const host = service.resource({ name: "row", table: rows, id: rows.key });
    expect(host.id).toBe(rows.key);
    expect(host.idField).toBe("key");
    expect(host.serviceName).toBe("declarations");
    expect(service.getResource("row")).toBe(host);
    expect(service.listResources()).toEqual([host]);
    expect(service.listActions()).toEqual([]);
    expect("create" in host).toBe(false);
  });

  it("infers a single primary key and rejects foreign identifiers", () => {
    const service = defineService("identifiers");
    expect(service.resource({ name: "row", table: rows }).idField).toBe("key");
    const other = sqliteTable("other", { id: integer("id").primaryKey() });
    expect(() =>
      service.resource({ name: "foreign", table: rows, id: other.id }),
    ).toThrow("belonging");
    const keyless = sqliteTable("keyless", { a: text("a"), b: text("b") });
    expect(() => service.resource({ name: "keyless", table: keyless })).toThrow(
      "requires an id column",
    );
    expect(() => service.resource({ name: "a/b", table: rows })).toThrow(
      "Invalid resource name",
    );
  });

  it("rejects duplicate declarations", () => {
    const service = defineService("declaration_lifecycle");
    service.resource({ name: "row", table: rows });
    expect(() => service.resource({ name: "row", table: rows })).toThrow(
      `duplicate resource "row"`,
    );
  });
});

// Compile-time assertions run as part of `bun run typecheck`.
const table = sqliteTable("typed_host", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
});
const service = defineService("typed_host");
const resource = service.resource({ name: "entry", table, id: table.id });
const plugin = defineResourcePlugin({
  name: "typed/example",
  setup({
    resource: host,
  }: ResourcePluginContext<typeof service, typeof resource>) {
    const exact: typeof table = host.table;
    return { extra: { title: exact.title } };
  },
});
const extended = resource.use(plugin);
const column: typeof table.title = extended.extra.title;
void column;
const identity: typeof table.id = extended.id;
void identity;
// @ts-expect-error A declaration has no CRUD capability until a plugin supplies it.
void resource.create;
// @ts-expect-error CRUD policies belong to a plugin, not the generic resource host.
service.resource({ name: "invalid", table, fields: { title: { read: true } } });
void Effect;
