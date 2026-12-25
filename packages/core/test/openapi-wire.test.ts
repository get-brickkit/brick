import { expect, test } from "bun:test";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import * as Brick from "../src";
import { recorded } from "./recorded";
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

test("OpenAPI groups a resource's routes under `service · resource` and marks them, as 0.16 did", async () => {
  const f = sqliteFixture({ articles }, [
    "create table articles (id integer primary key autoincrement, name text not null)",
  ]);
  const resource: any = f.service.resource({
    name: "article",
    table: articles,
  });
  Brick.crud(f.service, {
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
  const other = Brick.Service("other");
  other.action({ name: "ping", execute: () => Effect.succeed("pong") });

  const ours = grouping(
    JSON.parse(
      JSON.stringify(
        Brick.generateOpenApiSpec({ services: [f.service, other] }),
      ).replaceAll(f.service.name, "shop"),
    ),
  );
  expect(ours).toEqual(await recorded("openapi/grouping"));
});
