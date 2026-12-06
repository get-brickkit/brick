import { expect, test } from "bun:test";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import { crud, defineService, generateOpenApiSpec } from "../src";
import { classic } from "./classic";
import { sqliteFixture } from "./crud-helpers";
import { grouping } from "./openapi-grouping";

const articles = sqliteTable("articles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
});

test("OpenAPI groups a resource's routes under `service · resource` and marks them, as core does", async () => {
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
  const theirs: ReturnType<typeof grouping> = await classic(
    "openapi-parity/grouping",
  );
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
