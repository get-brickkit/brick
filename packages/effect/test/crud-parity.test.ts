import { expect, spyOn, test } from "bun:test";
import { inspect } from "node:util";
import {
  ActionExecutionError,
  ValidationError as CoreValidationError,
  defineAction as coreAction,
  brick as coreBrick,
  defineDatabase as coreDatabase,
  defineService as coreService,
  integer as coreInteger,
  resetGlobalRegistry,
  sqliteTable as coreSqliteTable,
  syncSchema,
  t as coreT,
  text as coreText,
} from "@brickkit/core";
import { crud as coreCrud } from "@brickkit/crud";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Schema } from "effect";
import { crud, defineAction } from "../src";
import { json, sqliteFixture } from "./crud-helpers";

const fields = {
  id: { read: true, filter: ["eq", "in", "gt"], sort: true },
  name: {
    read: true,
    create: true,
    update: true,
    filter: ["eq", "contains", "isNull"],
    sort: true,
  },
  note: { read: true, create: true, update: true, filter: ["isNull"] },
  rank: { read: true, create: true, filter: ["between"], sort: true },
} as const;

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

function classicApp(
  hooks: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) {
  resetGlobalRegistry();
  const table = coreSqliteTable("articles", {
    id: coreInteger("id").primaryKey({ autoIncrement: true }),
    name: coreText("name").notNull().unique(),
    note: coreText("note"),
    rank: coreInteger("rank").notNull().default(0),
  });
  const database = coreDatabase({ tables: [table] });
  syncSchema([table], database.getDb());
  const service = coreService("classic", { database });
  service.resource({ name: "article", table, id: table.id }).use(
    coreCrud({
      access: { authorize: () => true },
      operations: { bulkCreate: true, bulkDelete: true },
      fields: { ...fields, ...extra } as any,
      hooks: hooks as any,
    }),
  );
  return {
    app: coreBrick({ services: [service], docs: false, requestLogging: false }),
    base: "/api/classic/article",
  };
}

type Step = [method: string, path: string, body?: unknown];

const script: Step[] = [
  ["POST", "", { name: "alpha", note: "n", rank: 3 }],
  ["POST", "", { name: "beta", rank: 1 }],
  ["POST", "/bulk-create", { items: [{ name: "gamma" }, { name: "delta" }] }],
  ["GET", "/1"],
  ["GET", "/1?select=name&select=rank"],
  ["PATCH", "/2", { data: { name: "beta2", note: "x" } }],
  ["POST", "/query", {}],
  ["POST", "/query", { limit: 2, offset: 1, includeTotal: true }],
  ["POST", "/query", { orderBy: [{ field: "rank", direction: "desc" }] }],
  [
    "POST",
    "/query",
    { select: ["id"], where: { field: "id", op: "gt", value: 2 } },
  ],
  ["POST", "/query", { limit: 2, cursor: null }],
  [
    "POST",
    "/query",
    {
      where: {
        or: [
          { field: "name", op: "contains", value: "a" },
          { field: "rank", op: "between", value: [1, 2] },
        ],
      },
    },
  ],
  ["POST", "/find-one", { where: { field: "note", op: "isNull" } }],
  ["POST", "/find-one", { where: { field: "name", op: "eq", value: "none" } }],
  ["POST", "/count", { where: { field: "id", op: "in", value: [1, 2, 9] } }],
  ["POST", "/exists", {}],
  ["DELETE", "/4"],
  ["POST", "/bulk-delete", { ids: [3] }],
  ["POST", "/query", {}],
  // Failures answer with the same status and code.
  ["POST", "", { name: "alpha" }],
  ["POST", "", { name: "x", hidden: 1 }],
  ["POST", "", { name: 5 }],
  ["GET", "/99"],
  ["DELETE", "/99"],
  ["PATCH", "/1", { data: {} }],
  ["PATCH", "/1", { data: { id: 5 } }],
  ["POST", "/query", { limit: 0 }],
  ["POST", "/query", { select: ["nope"] }],
  ["POST", "/query", { where: { field: "note", op: "eq", value: "x" } }],
  ["POST", "/query", { cursor: "garbage" }],
  ["POST", "/bulk-delete", { ids: [] }],
  ["POST", "/bulk-delete", { ids: [1, 99] }],
  ["PUT", "/1", {}],
  ["GET", ""],
];

test("the same requests get the same answers as @brickkit/crud on core", async () => {
  const classic = classicApp();
  const next = effectApp();
  for (const [method, path, body] of script) {
    const answers = await Promise.all(
      [classic, next].map(async ({ app, base }) => {
        const response = await json(app, method, `${base}${path}`, body);
        const answer = await response.json().catch(() => undefined);
        return {
          status: response.status,
          body:
            response.status < 400
              ? answer
              : {
                  // Core's router answers an unmatched route with its own code.
                  code:
                    answer?.code === "not-found" ? "NOT_FOUND" : answer?.code,
                  ...(answer?.details ? { details: answer.details } : {}),
                },
        };
      }),
    );
    expect(answers[1], `${method} ${path} ${JSON.stringify(body)}`).toEqual(
      answers[0]!,
    );
  }
});

test("a row read with `select` or `include` answers as core does, though the contract row requires every column", async () => {
  const classic = classicApp(
    {},
    {
      tag: {
        read: true,
        schema: coreT.String(),
        resolve: ({ rows }: any) => rows.map((row: any) => `#${row.id}`),
      },
    },
  );
  const next = effectApp(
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
  const steps: Step[] = [
    ["POST", "", { name: "alpha", rank: 3 }],
    ["GET", "/1"],
    ["GET", "/1?select=name"],
    ["GET", "/1?include=tag"],
    ["GET", "/1?select=name&include=tag"],
    ["POST", "/query", { select: ["id", "note"], include: ["tag"] }],
    ["POST", "/find-one", { select: ["rank"] }],
    ["PATCH", "/1", { data: { name: "beta" } }],
  ];
  for (const [method, path, body] of steps) {
    const [expected, actual] = await Promise.all(
      [classic, next].map(async ({ app, base }) => {
        const response = await json(app, method, `${base}${path}`, body);
        return { status: response.status, body: await response.json() };
      }),
    );
    expect(actual, `${method} ${path} ${JSON.stringify(body)}`).toEqual(
      expected!,
    );
    expect(actual!.status).toBe(200);
  }
});

test("the OpenAPI document types a number id as core does, a number in the path", async () => {
  const [classic, next] = [classicApp(), effectApp()];
  const specs = [classic, next].map(({ app, base }) => {
    const { paths } = (app as any).openApiDocument();
    return paths[`${base}/{id}`] ?? paths[`${base}/:id`];
  });
  const idOf = (path: any) =>
    JSON.stringify(
      path?.get?.parameters?.find((parameter: any) => parameter.name === "id")
        ?.schema,
    );
  expect(idOf(specs[0])).toBeDefined();
  expect(idOf(specs[1])).toBe(idOf(specs[0]));
});

// A hook that throws or fails on the second item. Core prefixes only an ActionExecutionError; anything else passes through.
const hookErrors: Record<string, () => unknown> = {
  core: () => new ActionExecutionError("FORBIDDEN", "nope", 403),
  "core-502": () => new ActionExecutionError("UPSTREAM", "down", 502, { a: 1 }),
  validation: () =>
    new CoreValidationError("Bad input", [{ path: "/a", message: "required" }]),
  "core-500-cause": () =>
    new ActionExecutionError(
      "INTERNAL_SERVER_ERROR",
      "db failed",
      500,
      undefined,
      { cause: new Error("ROOT CAUSE") },
    ),
  plain: () => new Error("private"),
};
const hookForms: Record<string, (make: () => unknown) => unknown> = {
  throw: (make) => {
    throw make();
  },
  fail: (make) => Effect.fail(make()),
  die: (make) => Effect.die(make()),
};

for (const [kind, make] of Object.entries(hookErrors))
  for (const [form, run] of Object.entries(hookForms))
    test(`bulk create: a hook that does ${form} a ${kind} error answers as core does`, async () => {
      const log = spyOn(console, "error").mockImplementation(() => {});
      try {
        const body = { items: [{ name: "ok" }, { name: "bad" }] };
        const classic = classicApp({
          beforeCreate: ({ data }: any) => {
            if (data.name === "bad") throw make();
          },
        });
        const next = effectApp({
          beforeCreate: ({ data }: any) =>
            data.name === "bad" ? run(make) : Effect.void,
        });
        const answerOf = async ({
          app,
          base,
        }: {
          app: Parameters<typeof json>[0];
          base: string;
        }) => {
          log.mockClear();
          const response = await json(app, "POST", `${base}/bulk-create`, body);
          const { requestId: _, ...answer } = (await response.json()) as any;
          const logged = log.mock.calls
            .map((args) => args.map((arg) => inspect(arg)).join(" "))
            .join("\n");
          return {
            status: response.status,
            answer,
            lines: log.mock.calls.length,
            rootCause: logged.includes("ROOT CAUSE"),
          };
        };
        const a = await answerOf(classic);
        const b = await answerOf(next);
        expect(b).toEqual(a);
      } finally {
        log.mockRestore();
      }
    });

// A hook runs another action. Core logs what that action built from an unexpected throw (twice with the bulk's own log), and what it passed through once.
for (const kind of ["plain", "core-500-cause"])
  test(`bulk create: a hook that runs an action that throws a ${kind} error answers and logs as core does`, async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const make = hookErrors[kind]!;
      const inner = coreAction({
        execute: () => {
          throw make();
        },
      } as any);
      const innerEffect = defineAction({
        execute: () =>
          Effect.sync(() => {
            throw make();
          }),
      } as any);
      const body = { items: [{ name: "ok" }, { name: "bad" }] };
      const classic = classicApp({
        beforeCreate: async ({ data }: any) => {
          if (data.name === "bad") await (inner as any).run({});
        },
      });
      const next = effectApp({
        beforeCreate: ({ data }: any) =>
          data.name === "bad" ? (innerEffect as any).run({}) : Effect.void,
      });
      const answerOf = async ({
        app,
        base,
      }: {
        app: Parameters<typeof json>[0];
        base: string;
      }) => {
        log.mockClear();
        const response = await json(app, "POST", `${base}/bulk-create`, body);
        const { requestId: _, ...answer } = (await response.json()) as any;
        return {
          status: response.status,
          answer,
          lines: log.mock.calls.map((args) => args[1]),
        };
      };
      const a = await answerOf(classic);
      const b = await answerOf(next);
      expect(b).toEqual(a);
    } finally {
      log.mockRestore();
    }
  });
