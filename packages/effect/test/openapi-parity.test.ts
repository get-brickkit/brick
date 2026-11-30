import { expect, test } from "bun:test";
import {
  defineDatabase as coreDatabase,
  defineService as coreService,
  generateOpenApiSpec as coreOpenApi,
  integer as coreInteger,
  resetGlobalRegistry,
  sqliteTable as coreSqliteTable,
  text as coreText,
} from "@brickkit/core";
import { crud as coreCrud } from "@brickkit/crud";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import { crud, defineService, generateOpenApiSpec } from "../src";
import { sqliteFixture } from "./crud-helpers";

const articles = sqliteTable("articles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
});

/** What of a document groups its routes: the tags, and each operation's tags and resource. */
const grouping = (document: any) => ({
  tags: document.tags.map((tag: any) => [tag.name, tag.description]),
  operations: Object.fromEntries(
    Object.entries(document.paths).flatMap(([path, methods]: [string, any]) =>
      Object.entries(methods).map(([method, operation]: [string, any]) => [
        `${method} ${path}`,
        { tags: operation.tags, resource: operation["x-brick-resource"] },
      ]),
    ),
  ),
});

test("OpenAPI groups a resource's routes under `service · resource` and marks them, as core does", () => {
  resetGlobalRegistry();
  const table = coreSqliteTable("articles", {
    id: coreInteger("id").primaryKey({ autoIncrement: true }),
    name: coreText("name").notNull(),
  });
  const classic = coreService("shop", {
    database: coreDatabase({ tables: [table] }),
  });
  const article = classic.resource({ name: "article", table, id: table.id });
  article.use(
    coreCrud({ access: "public", fields: { id: { read: true } } } as any),
  );
  article.action({
    name: "archive",
    record: true,
    access: "public",
    execute: () => null,
  } as any);
  classic.action({ name: "ping", method: "GET", execute: () => "pong" });
  // Another service, to see each group stay after its own service's tag.
  const classicOther = coreService("other");
  classicOther.action({ name: "ping", execute: () => "pong" });

  const f = sqliteFixture({ articles }, [
    "create table articles (id integer primary key autoincrement, name text not null)",
  ]);
  const resource: any = f.service.resource({
    name: "article",
    table: articles,
  });
  crud(f.service, {
    name: "article",
    table: articles,
    access: "public",
    fields: { id: { read: true } },
  });
  resource.action({
    name: "archive",
    record: true,
    access: "public",
    execute: () => Effect.succeed(null),
  });
  f.service.action({
    name: "ping",
    method: "GET",
    execute: () => Effect.succeed("pong"),
  });
  const other = defineService("other");
  other.action({ name: "ping", execute: () => Effect.succeed("pong") });

  const ours = grouping(
    JSON.parse(
      JSON.stringify(
        generateOpenApiSpec({ services: [f.service, other] }),
      ).replaceAll(f.service.name, "shop"),
    ),
  );
  const theirs = grouping(coreOpenApi({ services: [classic, classicOther] }));
  expect(ours.tags.map(([name]: string[]) => name)).toEqual([
    "shop",
    "shop · article",
    "other",
  ]);
  expect(ours.operations["post /api/shop/article/query"]).toEqual({
    tags: ["shop · article"],
    resource: "article",
  });
  expect(ours.operations["post /api/shop/article/{id}/archive"]).toEqual({
    tags: ["shop · article"],
    resource: "article",
  });
  expect(ours.operations["get /api/shop/ping"]).toEqual({
    tags: ["shop"],
    resource: undefined,
  });
  // Every operation both versions have is grouped alike, and the tags are the same.
  const shared = Object.keys(ours.operations).filter(
    (key) => key in theirs.operations,
  );
  expect(shared.length).toBeGreaterThan(5);
  for (const key of shared)
    expect(ours.operations[key], key).toEqual(theirs.operations[key]);
  expect(ours.tags).toEqual(theirs.tags);
});
