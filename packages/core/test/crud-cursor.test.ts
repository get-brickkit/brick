import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import * as Brick from "../src";
import { sqliteFixture } from "./crud-helpers";

const posts = sqliteTable("posts", {
  id: integer("id").primaryKey(),
  title: text("title").notNull(),
  rank: integer("rank").notNull(),
  note: text("note"),
});
const ddl = [
  "create table posts (id integer primary key, title text not null, rank integer not null, note text)",
  // Ranks repeat, so the id has to break ties.
  ...Array.from(
    { length: 7 },
    (_, index) =>
      `insert into posts values (${index + 1}, 'p${index + 1}', ${(index + 1) % 3}, null)`,
  ),
];

function fixture(
  fields: Record<string, object> = {
    id: { read: true, sort: true },
    title: { read: true },
    rank: { read: true, sort: true },
    note: { read: true, sort: true },
  },
  seed: string[] = [],
) {
  const base = sqliteFixture({ posts }, [...ddl, ...seed]);
  const api: any = Brick.crud(base.service, {
    name: "post",
    table: posts,
    access: "public",
    fields,
  } as any);
  return { ...base, api };
}

async function walk(
  { api, run }: ReturnType<typeof fixture>,
  input: Record<string, unknown>,
) {
  const pages: number[][] = [];
  let cursor: string | null = null;
  do {
    const page: any = await run(api.list.run({ ...input, cursor }));
    pages.push(page.items.map((item: { id: number }) => item.id));
    cursor = page.nextCursor;
  } while (cursor);
  return pages;
}

test("cursor pages walk every row once, ties broken by the id", async () => {
  const f = fixture();
  expect(await walk(f, { limit: 3 })).toEqual([[1, 2, 3], [4, 5, 6], [7]]);
  // rank desc: 2 (2, 5), 1 (1, 4, 7), 0 (3, 6)
  expect(
    await walk(f, {
      limit: 2,
      orderBy: [{ field: "rank", direction: "desc" }],
    }),
  ).toEqual([[2, 5], [1, 4], [7, 3], [6]]);
});

test("a cursor page keeps the selection, the total and the offset fields", async () => {
  const { api, run } = fixture();
  const first = await run(
    api.list.run({
      limit: 4,
      select: ["title"],
      includeTotal: true,
      cursor: null,
    }),
  );
  expect(first).toEqual({
    items: ["p1", "p2", "p3", "p4"].map((title) => ({ title })),
    total: 7,
    limit: 4,
    offset: 0,
    nextCursor: expect.any(String),
  });
  const second = await run(
    api.list.run({
      limit: 4,
      select: ["title"],
      includeTotal: true,
      cursor: first.nextCursor,
    }),
  );
  expect(second).toMatchObject({ total: 7, nextCursor: null });
  expect(second.items).toEqual(["p5", "p6", "p7"].map((title) => ({ title })));
  // Offset pagination is unchanged: no nextCursor.
  expect(await run(api.list.run({ limit: 1 }))).toEqual({
    items: [{ id: 1, title: "p1", rank: 1, note: null }],
    limit: 1,
    offset: 0,
  });
});

test("a cursor comes back whatever the length of its sort value", async () => {
  const f = fixture({ id: { read: true }, title: { read: true, sort: true } }, [
    `insert into posts values (8, '${"x".repeat(10_000)}', 0, null)`,
    `insert into posts values (9, '${"\u5b57".repeat(1_500)}', 0, null)`,
  ]);
  expect(
    await walk(f, {
      limit: 1,
      orderBy: [{ field: "title", direction: "desc" }],
    }),
  ).toEqual([[9], [8], [7], [6], [5], [4], [3], [2], [1]]);
});

test("bad cursors are 400s", async () => {
  const { api, run, fails } = fixture();
  const { nextCursor } = await run(api.list.run({ limit: 1, cursor: null }));
  expect(
    await fails(api.list.run({ cursor: nextCursor, offset: 2 })),
  ).toMatchObject({ code: "BAD_REQUEST" });
  expect(
    await fails(
      api.list.run({
        cursor: nextCursor,
        orderBy: [{ field: "rank", direction: "asc" }],
      }),
    ),
  ).toMatchObject({ message: "Invalid cursor for this orderBy" });
  expect(await fails(api.list.run({ cursor: "not a cursor" }))).toMatchObject({
    code: "BAD_REQUEST",
  });
  const forged = Buffer.from(JSON.stringify(["", ["1 OR 1=1"]])).toString(
    "base64url",
  );
  expect(await fails(api.list.run({ cursor: forged }))).toMatchObject({
    code: "BAD_REQUEST",
  });
  expect(
    await fails(
      api.list.run({
        cursor: null,
        orderBy: [{ field: "note", direction: "asc" }],
      }),
    ),
  ).toMatchObject({
    message: "Cursor pagination needs sort fields that are not null",
  });
  // findOne takes no cursor.
  expect(await fails(api.findOne.run({ cursor: null }))).toMatchObject({
    status: 400,
  });
});

test("the OpenAPI document carries cursor and nextCursor", () => {
  const { service } = fixture();
  const spec = Brick.generateOpenApiSpec({ services: [service] });
  const operation = spec.paths[`/api/${service.name}/post/query`].post;
  expect(
    operation.requestBody.content["application/json"].schema.properties,
  ).toHaveProperty("cursor");
  expect(
    operation.responses["200"].content["application/json"].schema.properties,
  ).toHaveProperty("nextCursor");
});

test("a cursor holds only values the caller can read unscrubbed", async () => {
  const forged = (values: unknown[]) =>
    Buffer.from(JSON.stringify(["rank:asc", values])).toString("base64url");
  // rank sorts but is not readable: a cursor would leak it, and a forged one
  // would range-filter on it.
  const sortOnly = fixture({
    id: { read: true },
    title: { read: true },
    rank: { sort: true },
  });
  const byRank = { orderBy: [{ field: "rank", direction: "asc" }] };
  for (const cursor of [null, forged([1, 0])])
    expect(
      await sortOnly.fails(sortOnly.api.list.run({ ...byRank, cursor })),
    ).toMatchObject({ code: "BAD_REQUEST" });
  // Offset pages still sort on it.
  expect(
    (await sortOnly.run(sortOnly.api.list.run({ ...byRank, limit: 1 }))).items,
  ).toEqual([{ id: 3, title: "p3" }]);
  // An unreadable id breaks every cursor's ties.
  const hiddenId = fixture({ title: { read: true } });
  expect(
    await hiddenId.fails(hiddenId.api.list.run({ cursor: null })),
  ).toMatchObject({ code: "BAD_REQUEST" });
  // Which rows a filter matches, or their order, would tell a scrubbed value.
  const scrub = () => Effect.succeed(0);
  for (const [option, policy] of [
    ["sort", { sort: true }],
    ["filter", { filter: ["eq"] }],
  ] as const)
    expect(() =>
      fixture({ id: { read: true }, rank: { read: true, scrub, ...policy } }),
    ).toThrow(`has \`scrub\` and cannot have \`${option}\``);
});

test("a page starts at its cursor in the index, and reads no row before it", async () => {
  const f = fixture(undefined, ["create index by_rank on posts (rank, id)"]);
  for (const direction of ["asc", "desc"]) {
    const input = { limit: 2, orderBy: [{ field: "rank", direction }] };
    const first: any = await f.run(f.api.list.run({ ...input, cursor: null }));
    const seen: string[] = [];
    const query = Database.prototype.query;
    const spy = spyOn(Database.prototype, "query").mockImplementation(function (
      this: Database,
      text: string,
    ) {
      if (text.startsWith("select")) {
        seen.push(text);
        const plan = this.prepare(`explain query plan ${text}`).all() as {
          detail: string;
        }[];
        // An index range from the cursor's rank on, where `scan` starts at the first row.
        expect(plan[0]!.detail).toMatch(
          /^SEARCH posts USING (COVERING )?INDEX by_rank \(rank[<>]\?\)$/,
        );
      }
      return query.call(this, text);
    } as any);
    try {
      await f.run(f.api.list.run({ ...input, cursor: first.nextCursor }));
    } finally {
      spy.mockRestore();
    }
    expect(seen).toHaveLength(1);
  }
});
