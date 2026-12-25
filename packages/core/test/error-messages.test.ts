/* oxlint-disable require-yield -- a handler that forgets its yield* is what one test is about */
import { expect, it, spyOn } from "bun:test";
import { SQL } from "bun";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Schema, SchemaGetter, SchemaIssue } from "effect";
import * as Brick from "../src";
import { postJson, track } from "./helpers";

/** Calls the action that `config` makes, and gives its answer, what the server logged and what its spans recorded. */
async function callOf(config: object) {
  const capture = Symbol.for(Brick.GLOBAL_SYMBOL.logsCapture);
  Brick.spanStore.clear();
  const service = Brick.Service("shop");
  // `any`: TypeScript refuses these mistakes, and a cast or a JavaScript file does not.
  service.action({ name: "sell", public: true, ...config } as any);
  const app = track(
    Brick.App({ services: [service], requestLogging: false, telemetry: true }),
  );
  const lines: string[] = [];
  const log = spyOn(console, "error").mockImplementation((...args) => {
    lines.push(args.map((arg) => Bun.inspect(arg)).join(" "));
  });
  (globalThis as Record<symbol, unknown>)[capture] = true;
  try {
    const response = await postJson(app, "/api/shop/sell");
    const body = await response.text();
    await Bun.sleep(20);
    return {
      status: response.status,
      body,
      log: lines.join("\n"),
      spans: JSON.stringify(Brick.spanStore.spans()),
    };
  } finally {
    delete (globalThis as Record<symbol, unknown>)[capture];
    log.mockRestore();
  }
}

const Receipt = Schema.Struct({
  total: Schema.Number,
  items: Schema.Array(Schema.Struct({ sku: Schema.String })),
});

it("logs which fields of an output are wrong, and tells the caller nothing of them", async () => {
  const { status, body, log } = await callOf({
    output: Receipt,
    execute: () =>
      Effect.succeed({ total: "hunter2", items: [{ sku: "a" }, { sku: 7 }] }),
  });
  expect(status).toBe(500);
  expect(log).toContain(
    "Validation failed for action 'sell' output. /total: Expected number; /items/1/sku: Expected string",
  );
  // The value may be a secret: neither side sees it.
  expect(log).not.toContain("hunter2");
  expect(body).not.toContain("total");
});

const Key = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter(
      (value: string) => value.startsWith("sk_") || `${value} is not a key`,
    ),
  ),
);
const Entries = Schema.Record(
  Schema.String,
  Schema.Struct({ key: Schema.optional(Brick.Sensitive(Key)) }),
);

interface Tree {
  readonly size: number;
  readonly children: ReadonlyArray<Tree>;
}
const Tree = Schema.Struct({
  size: Schema.Number,
  children: Schema.Array(Schema.suspend((): Schema.Codec<Tree> => Tree)),
});
const Texts = Schema.Array(Schema.String);

/** A field whose `encode` fails with the issue that `build` makes of the value. */
const refusing = (build: (value: string) => SchemaIssue.Issue) =>
  Schema.Struct({
    at: Schema.String.pipe(
      Schema.decodeTo(Schema.Struct({ id: Schema.String, texts: Texts }), {
        decode: SchemaGetter.transform((id: string) => ({ id, texts: [] })),
        encode: SchemaGetter.transformEffect(({ id }) =>
          Effect.fail(build(id)),
        ),
      }),
    ),
  });

it.each<[string, Schema.Top, unknown, string]>([
  ...(
    [
      ["a nullable number", Schema.NullOr(Schema.Number), "number"],
      ["an optional number", Schema.optional(Schema.Number), "number"],
      ["an optional boolean", Schema.optional(Schema.Boolean), "boolean"],
      ["an optional nullable", Schema.NullishOr(Schema.Number), "number"],
    ] as const
  ).map(([what, at, type]): [string, Schema.Top, unknown, string] => [
    what,
    Schema.Struct({ at }),
    { at: "hunter2" },
    `/at: Expected ${type}`,
  ]),
  [
    "a nullable string",
    Schema.Struct({ at: Schema.NullOr(Schema.String) }),
    { at: 7 },
    "/at: Expected string",
  ],
  [
    "a type that a transformation made",
    refusing(
      (id) => new SchemaIssue.InvalidType(Schema.Literal(id).ast, id, {}),
    ),
    { at: { id: "hunter2", texts: [] } },
    "/at: Failed a check",
  ],
  [
    "a struct that a transformation made",
    refusing(
      (id) =>
        new SchemaIssue.Composite(Schema.Struct({ [id]: Schema.String }).ast, [
          new SchemaIssue.Pointer([id], new SchemaIssue.MissingKey(undefined)),
        ]),
    ),
    { at: { id: "hunter2", texts: [] } },
    "/at: Failed a check",
  ],
  [
    "an array position that a transformation made",
    refusing(
      () =>
        new SchemaIssue.Composite(Texts.ast, [
          new SchemaIssue.Pointer([4242], new SchemaIssue.InvalidValue()),
        ]),
    ),
    { at: { id: "hunter2", texts: [] } },
    "/at/<key>: Failed a check",
  ],
  [
    "a recursive schema",
    Tree,
    { size: 1, children: [{ size: "hunter2", children: [] }] },
    "/children/0/size: Expected number",
  ],
  [
    "a custom message",
    Schema.Struct({ key: Key }),
    { key: "hunter2" },
    "/key: Failed a check",
  ],
  [
    "a custom message on a marked field",
    Schema.Struct({ key: Schema.optional(Brick.Sensitive(Key)) }),
    { key: "hunter2" },
    "/key: Failed a check",
  ],
  [
    "a check that names a path of its own",
    Schema.Struct({ key: Schema.String }).pipe(
      Schema.check(
        Schema.makeFilter(({ key }: { key: string }) => ({
          path: [key],
          issue: `${key} is wrong`,
        })),
      ),
    ),
    { key: "hunter2" },
    "Failed a check",
  ],
  [
    "a message annotation",
    Schema.Struct({ key: Schema.Number.annotate({ message: "no hunter2" }) }),
    { key: "hunter2" },
    "/key: Expected number",
  ],
  [
    "the keys of a record",
    Schema.Record(Schema.String, Schema.Number),
    { hunter2: "x", other: "x" },
    "/<key>: Expected number",
  ],
  [
    "the keys of a record of marked fields",
    Entries,
    { hunter2: { key: "hunter2" } },
    "/<key>/key: Failed a check",
  ],
  [
    "a record key that is escaped",
    Schema.Record(Schema.String, Schema.Number),
    { "hunter2/a~b": "x" },
    "/<key>: Expected number",
  ],
  [
    "a declared name that is escaped",
    Schema.Struct({ "a/b": Schema.Number }),
    { "a/b": "hunter2" },
    "/a~1b: Expected number",
  ],
  [
    "a nested array",
    Schema.Struct({ rows: Schema.Array(Schema.Array(Entries)) }),
    { rows: [[], [{}, { hunter2: { key: "hunter2" } }]] },
    "/rows/1/1/<key>/key: Failed a check",
  ],
  [
    "a union",
    Schema.Struct({ either: Schema.Union([Key, Schema.Number]) }),
    { either: "hunter2" },
    "/either: Expected union value",
  ],
  [
    "a type of its own",
    Schema.Struct({ at: Schema.Date }),
    { at: "hunter2" },
    "/at: Expected another type",
  ],
  [
    "a missing field",
    Schema.Struct({ key: Key }),
    { hunter2: 1 },
    "/key: Expected required property",
  ],
])(
  "names fields and types only, for %s",
  async (_what, output, result, expected) => {
    const { status, body, log, spans } = await callOf({
      output,
      execute: () => Effect.succeed(result),
    });
    const line = `Validation failed for action 'sell' output. ${expected}`;
    expect(status).toBe(500);
    expect(log.split(line)[1]).toStartWith('"');
    expect(spans).toContain(line);
    for (const text of [log, spans, body])
      expect(text).not.toContain("hunter2");
  },
);

it("logs five issues of an output at most, and how many are left", async () => {
  const { log } = await callOf({
    output: Receipt,
    execute: () =>
      Effect.succeed({
        total: 1,
        items: Array.from({ length: 9 }, () => ({ sku: 7 })),
      }),
  });
  expect(log.match(/Expected string/g)).toHaveLength(5);
  expect(log).toContain("and 4 more");
});

it("says that a yield* is missing when the result is an Effect", async () => {
  const { status, log } = await callOf({
    output: Receipt,
    execute: function* () {
      return Effect.succeed({ total: 1, items: [] });
    },
  });
  expect(status).toBe(500);
  expect(log).toContain("Write `return yield* ...`");
});

it.each([
  ["a Promise", async () => ({ total: 1 })],
  [
    "an async generator",
    async function* () {
      yield 1;
    },
  ],
  ["nothing", () => undefined],
  ["a plain value", () => ({ total: 1 })],
  ["a plain value", () => null],
])(
  "says that a callback returned %s, and what to write",
  async (what, execute) => {
    const { status, body, log } = await callOf({ execute });
    expect(status).toBe(500);
    expect(log).toContain(
      `The callback of 'shop.sell' returned ${what}. Write it as function*`,
    );
    expect(body).not.toContain("callback");
  },
);

it("survives an async callback that rejects", async () => {
  const unhandled: unknown[] = [];
  const note = (reason: unknown) => void unhandled.push(reason);
  process.on("unhandledRejection", note);
  try {
    const { status, body, log } = await callOf({
      execute: async () => {
        throw new Error("no stock");
      },
    });
    expect(log).toContain("The Promise of 'shop.sell' rejected");
    expect(log).toContain("no stock");
    expect(body).not.toContain("no stock");
    expect(status).toBe(500);
    expect(log).toContain("returned a Promise");
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", note);
  }
});

it("does not wait for the Promise of an async callback", async () => {
  const { status, log } = await callOf({
    execute: () => new Promise(() => {}),
  });
  expect(status).toBe(500);
  expect(log).toContain("returned a Promise");
});

it("does not run a lazy query that a callback returned", async () => {
  const sqlite = new SQL("sqlite://:memory:");
  await sqlite`create table sales (id integer)`;
  let drizzled = false;
  const builder = {
    // oxlint-disable-next-line unicorn/no-thenable -- what a promise-based query builder is
    then: () => {
      drizzled = true;
    },
  };
  for (const query of [
    () => sqlite`insert into sales values (1)`,
    () => builder,
  ]) {
    const { status, log } = await callOf({ execute: query });
    expect(status).toBe(500);
    expect(log).toContain("returned a Promise");
  }
  await Bun.sleep(5);
  expect(await sqlite`select id from sales`).toHaveLength(0);
  expect(drizzled).toBe(false);
  await sqlite.close();
});

it("names the columns of the table for an unknown CRUD field", () => {
  const notes = sqliteTable("notes", {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
  });
  const database = Brick.Database("main", {
    sqlite: ":memory:",
    tables: { notes },
  });
  const service = Brick.Service("notes", { database });
  expect(() =>
    Brick.crud(service, {
      name: "note",
      table: notes,
      access: "public",
      fields: { id: { read: true }, titel: { read: true } },
    } as any),
  ).toThrow(
    "Unknown CRUD field 'titel' on 'note': the table has id, title. A field that is no column needs `resolve`.",
  );
});

it("says how to pick another port when the port is taken", () => {
  const taken = Bun.serve({ port: 0, fetch: () => new Response() });
  try {
    const app = track(Brick.App({ services: [], requestLogging: false }));
    expect(() => app.listen(taken.port!)).toThrow(
      `Brick: port ${taken.port} is already in use. Stop what listens on it, or use another one: set PORT, or pass --port to the brick command.`,
    );
  } finally {
    taken.stop(true);
  }
});
