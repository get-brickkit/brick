import { expect, spyOn, test } from "bun:test";
import { inspect } from "node:util";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Schema } from "effect";
import { crud, defineAction } from "../src";
import { classic } from "./classic";
import { ActionExecutionError, ValidationError } from "./classic-errors";
import { json, sqliteFixture } from "./crud-helpers";
import {
  actionAnswer,
  bulkAnswer,
  bulkBody,
  fields,
  hookErrors,
  readAnswer,
  script,
  scriptAnswer,
  selectSteps,
} from "./crud-parity-shared";

const articles = sqliteTable("articles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  note: text("note"),
  rank: integer("rank").notNull().default(0),
});

function effectApp(
  hooks: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) {
  const f = sqliteFixture({ articles }, [
    "create table articles (id integer primary key autoincrement, name text not null unique, note text, rank integer not null default 0)",
  ]);
  crud(f.service, {
    name: "article",
    table: articles,
    access: { authorize: () => Effect.succeed(true) },
    operations: { bulkCreate: true, bulkDelete: true },
    fields: { ...fields, ...extra },
    hooks,
  } as any);
  return { app: f.app(), base: `/api/${f.service.name}/article` };
}

test("the same requests get the same answers as @brickkit/crud on core", async () => {
  const expected = await classic<unknown[]>("crud-parity/script");
  expect(expected).toHaveLength(script.length);
  const { app, base } = effectApp();
  for (const [index, [method, path, body]] of script.entries())
    expect(
      await scriptAnswer(await json(app, method, `${base}${path}`, body)),
      `${method} ${path} ${JSON.stringify(body)}`,
    ).toEqual(expected[index] as any);
});

test("a row read with `select` or `include` answers as core does, though the contract row requires every column", async () => {
  const expected = await classic<any[]>("crud-parity/select-include");
  expect(expected).toHaveLength(selectSteps.length);
  const { app, base } = effectApp(
    {},
    {
      tag: {
        read: true,
        schema: Schema.String,
        resolve: ({ rows }: any) =>
          Effect.succeed(rows.map((row: any) => `#${row.id}`)),
      },
    },
  );
  for (const [index, [method, path, body]] of selectSteps.entries()) {
    const actual = await readAnswer(
      await json(app, method, `${base}${path}`, body),
    );
    expect(actual, `${method} ${path} ${JSON.stringify(body)}`).toEqual(
      expected[index],
    );
    expect(actual.status).toBe(200);
  }
});

test("the OpenAPI document types a number id as core does, a number in the path", async () => {
  const { app, base } = effectApp();
  const { paths } = (app as any).openApiDocument();
  const path = paths[`${base}/{id}`] ?? paths[`${base}/:id`];
  const idOf = JSON.stringify(
    path?.get?.parameters?.find((parameter: any) => parameter.name === "id")
      ?.schema,
  );
  const expected = await classic<string>("crud-parity/openapi-id");
  expect(expected).toBeDefined();
  expect(idOf).toBe(expected);
});

const hookKinds = hookErrors({ ActionExecutionError, ValidationError });
const hookForms: Record<string, (make: () => unknown) => unknown> = {
  throw: (make) => {
    throw make();
  },
  fail: (make) => Effect.fail(make()),
  die: (make) => Effect.die(make()),
};

for (const [kind, make] of Object.entries(hookKinds))
  for (const [form, run] of Object.entries(hookForms))
    test(`bulk create: a hook that does ${form} a ${kind} error answers as core does`, async () => {
      const expected = await classic("crud-parity/bulk-hook", kind);
      const log = spyOn(console, "error").mockImplementation(() => {});
      try {
        const { app, base } = effectApp({
          beforeCreate: ({ data }: any) =>
            data.name === "bad" ? run(make) : Effect.void,
        });
        log.mockClear();
        const response = await json(
          app,
          "POST",
          `${base}/bulk-create`,
          bulkBody,
        );
        expect(await bulkAnswer(response, log, inspect)).toEqual(expected);
      } finally {
        log.mockRestore();
      }
    });

// A hook runs another action. Core logs what that action built from an unexpected throw (twice with the bulk's own log), and what it passed through once.
for (const kind of ["plain", "core-500-cause"])
  test(`bulk create: a hook that runs an action that throws a ${kind} error answers and logs as core does`, async () => {
    const expected = await classic("crud-parity/bulk-hook-action", kind);
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const make = hookKinds[kind]!;
      const inner = defineAction({
        execute: () =>
          Effect.sync(() => {
            throw make();
          }),
      } as any);
      const { app, base } = effectApp({
        beforeCreate: ({ data }: any) =>
          data.name === "bad" ? (inner as any).run({}) : Effect.void,
      });
      log.mockClear();
      const response = await json(app, "POST", `${base}/bulk-create`, bulkBody);
      expect(await actionAnswer(response, log)).toEqual(expected);
    } finally {
      log.mockRestore();
    }
  });
