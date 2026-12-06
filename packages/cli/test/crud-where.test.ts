import { afterEach, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { brick, crud, defineDatabase, defineService } from "@brickkit/effect";
import { sql } from "../../effect/node_modules/drizzle-orm";
import {
  integer,
  sqliteTable,
  text,
} from "../../effect/node_modules/drizzle-orm/sqlite-core";
import { generateClientContract } from "../src/client-contract";

const table = sqliteTable("contract_pages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  slug: text("slug"),
});

const apps: ReturnType<typeof app>[] = [];
afterEach(async () => {
  for (const application of apps.splice(0)) await application.stop();
});

function app() {
  const database = defineDatabase({ tables: { table }, sqlite: ":memory:" });
  const service = defineService("content", { database });
  crud(service, {
    name: "page",
    table,
    access: "public",
    fields: {
      id: { read: true, filter: ["eq", "in", "isNull"] },
      title: {
        read: true,
        create: true,
        filter: ["eq", "contains", "notIn"],
      },
      slug: { read: true, filter: ["eq", "ne"] },
    },
  });
  const migrate = Layer.effectDiscard(
    Effect.flatMap(database.Database, (db) =>
      db.run(
        sql.raw(
          "create table contract_pages (id integer primary key autoincrement, title text not null, slug text)",
        ),
      ),
    ),
  ).pipe(Layer.provide(database.layer));
  const application = brick({
    services: [service],
    layer: migrate,
    requestLogging: false,
  });
  apps.push(application);
  return application;
}

it("generates readable named where types instead of hash aliases", () => {
  const source = generateClientContract(app());
  const whereLine = source
    .split("\n")
    .find((line) => line.startsWith("export type BrickWhere_page ="));
  // The where is recursive, so it refers to itself by name.
  expect(whereLine).toContain('{ "and": Array<BrickWhere_page>; }');
  expect(whereLine).toContain('{ "or": Array<BrickWhere_page>; }');
  expect(whereLine).toContain('{ "field": "id"; "op": "isNull"; }');
  // A leaf type keeps one field's operator, with that field's value type.
  const leaves = source
    .split("\n")
    .filter((line) => line.startsWith("export type BrickSchema_"));
  const ops = (field: string) =>
    leaves
      .filter((line) => line.includes(`"field": "${field}"`))
      .map((line) => {
        expect(line.match(/"field"/g)).toHaveLength(1);
        return /"op": "(\w+)"/.exec(line)![1];
      });
  expect(ops("title")).toEqual(["eq", "contains", "notIn"]);
  expect(ops("slug")).toEqual(["eq", "ne"]);
  expect(ops("id")).toEqual(["eq", "in"]);
});

it("emits the named where schema in OpenAPI and still queries through it", async () => {
  const application = app();
  const spec = await (
    await application.handle(new Request("http://localhost/openapi.json"))
  ).json();
  expect(Object.keys(spec.components.schemas)).toContain("Where:page");
  const call = (path: string, body?: unknown) =>
    application.handle(
      new Request(`http://localhost/api/content/page${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  await (await call("", { title: "Hello" })).json();
  await (await call("", { title: "Other" })).json();
  expect(
    await (
      await call("/query", {
        where: {
          or: [
            { field: "title", op: "contains", value: "ell" },
            {
              and: [
                { field: "id", op: "in", value: [2] },
                { field: "title", op: "notIn", value: ["x"] },
              ],
            },
          ],
        },
      })
    ).json(),
  ).toMatchObject({ items: [{ title: "Hello" }, { title: "Other" }] });
  expect(
    (await call("/query", { where: { field: "id", op: "eq", value: "x" } }))
      .status,
  ).toBe(400);
});
