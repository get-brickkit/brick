/* oxlint-disable require-yield -- a handler that forgets its yield* is what one test is about */
import { expect, it, spyOn, onTestFinished } from "bun:test";
import { SQL } from "bun";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  Cause,
  Context,
  Effect,
  Layer,
  Schema,
  SchemaGetter,
  SchemaIssue,
  SchemaTransformation,
} from "effect";
import * as Brick from "../src";
import { asFailure } from "../src/errors";
import { prettyCause, shownError } from "../src/validation-issues";
import { OUTBOX_DDL, waitFor } from "./events-helpers";
import { postJson, sqliteFile, track } from "./helpers";
import { recordSpans } from "./record-spans";

/** Calls the action that `config` makes, and gives its answer, what the server logged and what its spans recorded. */
async function callOf(config: object) {
  const capture = Symbol.for(Brick.GLOBAL_SYMBOL.logsCapture);
  Brick.spanStore.clear();
  const service = Brick.Service("shop");
  // `any`: TypeScript refuses these mistakes, and a cast or a JavaScript file does not.
  service.action({ name: "sell", public: true, ...config } as any);
  onTestFinished(recordSpans());
  const app = track(Brick.App({ services: [service], requestLogging: false }));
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

it("leaves no rejection behind when an app is stopped after its port was taken", async () => {
  const taken = Bun.serve({ port: 0, fetch: () => new Response() });
  const lost: unknown[] = [];
  const onLost = (error: unknown) => void lost.push(error);
  process.on("unhandledRejection", onLost);
  try {
    const app = Brick.App({
      services: [],
      requestLogging: false,
      layer: Layer.effectDiscard(Effect.sleep(20)),
    });
    expect(() => app.listen(taken.port!)).toThrow("already in use");
    await app.stop();
    await Bun.sleep(50);
    expect(lost).toEqual([]);
  } finally {
    process.off("unhandledRejection", onLost);
    taken.stop(true);
  }
});

it.each(["stays", "listens on another port"])(
  "logs a start that fails once, when the port was taken and the app %s",
  async (then) => {
    const taken = Bun.serve({ port: 0, fetch: () => new Response() });
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const app = track(
        Brick.App({
          services: [],
          requestLogging: false,
          layer: Layer.effectDiscard(
            Effect.andThen(Effect.sleep(20), Effect.die(new Error("no layer"))),
          ),
        }),
      );
      expect(() => app.listen(taken.port!)).toThrow("already in use");
      if (then !== "stays") app.listen(0);
      const starts = () =>
        logged.mock.calls.filter((call) =>
          call.join(" ").includes("The app failed to start"),
        );
      await waitFor(() => starts().length > 0);
      await Bun.sleep(50);
      expect(starts()).toHaveLength(1);
      expect(starts()[0]!.join(" ")).toContain("no layer");
    } finally {
      logged.mockRestore();
      taken.stop(true);
    }
  },
);

const KEY = "customer-key-123456";
const Told = Schema.String.check(
  Schema.makeFilter((value: string) => `custom says ${value}`),
);
const Thrown = Schema.String.check(
  Schema.makeFilter((value: string) => {
    throw new RangeError(`thrown for ${value}`);
  }),
);
class Made extends Schema.Class<Made>("Made")({ told: Told }) {}

it.each([
  [
    "output with a custom message",
    { output: Told, execute: () => Effect.succeed(KEY) },
  ],
  [
    "output with a check that throws",
    { output: Thrown, execute: () => Effect.succeed(KEY) },
  ],
  [
    "input with a check that throws",
    {
      input: Schema.Struct({
        held: Thrown.pipe(Schema.withDecodingDefaultKey(Effect.succeed(KEY))),
      }),
      execute: () => Effect.void,
    },
  ],
  [
    "record key in an output",
    {
      output: Schema.Record(Schema.String, Schema.Number),
      execute: () => Effect.succeed({ [KEY]: "x" }),
    },
  ],
  [
    "class made in execute",
    { execute: () => Effect.sync(() => new Made({ told: KEY })) },
  ],
  [
    "schema that execute decodes with",
    { execute: () => Schema.decodeUnknownEffect(Told)(KEY).pipe(Effect.orDie) },
  ],
  [
    "cause that execute logs",
    {
      execute: () =>
        Schema.decodeUnknownEffect(Told)(KEY).pipe(
          Effect.catchCause((cause) => Effect.logError("not decoded", cause)),
        ),
    },
  ],
])("logs an %s without the value", async (_, config) => {
  const { log, spans, body } = await callOf(config);
  expect(log).toMatch(/not decoded|action 'sell'|action error/);
  for (const seen of [log, spans, body]) expect(seen).not.toContain(KEY);
  // Where it went wrong is still told.
  expect(log).toMatch(/Failed a check|threw this error|<key>: Expected number/);
});

it("logs and stores a refused event payload without the value", async () => {
  const { file, sqlite } = sqliteFile();
  const database = Brick.Database("main", {
    tables: { outbox: Brick.outboxTable("sqlite") },
    sqlite: file,
  });
  const orders = Brick.Service("orders", {
    database,
    events: {
      sent: Schema.Struct({ told: Told }),
      loose: Schema.Struct({ told: Schema.String }),
    },
  });
  // As after a deploy that made the schema of a stored event stricter.
  const stricter = Brick.Service("orders", {
    events: { loose: Schema.Struct({ told: Told }) },
  });
  const pay = orders.action({
    name: "pay",
    input: Schema.Struct({ stored: Schema.Boolean }),
    execute: ({ input }) =>
      Brick.emitEvent(input.stored ? orders.events.loose : orders.events.sent, {
        told: KEY,
      }),
  });
  expect(pay.name).toBe("pay");
  orders.listener({
    name: "strict",
    on: stricter.events.loose,
    maxAttempts: 1,
    run: () => Effect.void,
  } as any);
  const migrate = Layer.effectDiscard(
    Effect.flatMap(database.Database, (db) => db.run(OUTBOX_DDL)),
  ).pipe(Layer.provide(database.layer));
  const lines: string[] = [];
  const log = spyOn(console, "error").mockImplementation((...args) => {
    lines.push(args.map((arg) => Bun.inspect(arg)).join(" "));
  });
  try {
    const app = track(
      Brick.App({
        services: [orders],
        layer: Layer.merge(database.layer, migrate) as any,
        requestLogging: false,
      } as any),
    );
    expect(
      (await postJson(app, "/api/orders/pay", { stored: false })).status,
    ).toBe(500);
    expect(
      (await postJson(app, "/api/orders/pay", { stored: true })).status,
    ).toBe(200);
    const stored = () =>
      (sqlite.query("select last_error as e from brick_outbox").get() as any)
        ?.e as string | null | undefined;
    await waitFor(() => Boolean(stored()));
    expect(stored()).toContain("/told: Failed a check");
  } finally {
    log.mockRestore();
  }
  expect(lines.join("\n")).toContain("/told: Failed a check");
  expect(lines.join("\n")).not.toContain(KEY);
});

it("keeps the class of a failure whose cause is a schema's error", () => {
  const cause = Effect.runSync(
    Effect.flip(Schema.decodeUnknownEffect(Told)(KEY)),
  );
  const failure = Object.assign(new Brick.NotFound({ message: "no order" }), {
    cause,
  });
  const shown = shownError(failure);
  expect(shown).toBeInstanceOf(Brick.NotFound);
  expect(asFailure(shown)).toBeDefined();
  expect(Bun.inspect(shown)).not.toContain(KEY);
  expect(prettyCause(Cause.fail(failure))).not.toContain(KEY);
});

it("shows an error whose causes lead back to it", () => {
  const first = new Error("first");
  first.cause = new Error("second", { cause: first });
  expect(prettyCause(Cause.die(first))).toContain("second");
});

it("says where a schema's error came from, and which service it lacks", async () => {
  const thrown = await callOf({
    execute: function* () {
      return yield* Schema.decodeUnknownEffect(Told)(KEY).pipe(Effect.orDie);
    },
  });
  expect(thrown.log).toMatch(/at (action )?shop\.sell/);
  expect(thrown.log).toContain("at POST /api/shop/sell");
  expect(thrown.log).not.toContain(KEY);

  class Lacking extends Context.Service<Lacking, string>()("t/Key") {}
  const keyed = Schema.String.pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transformEffect<string, string, any, any>({
        decode: (text) => Effect.as(Effect.service(Lacking), text),
        encode: (text) => Effect.as(Effect.service(Lacking), text),
      }),
    ),
  );
  const lacking = await callOf({
    output: keyed as any,
    execute: () => Effect.succeed(KEY),
  });
  expect(lacking.status).toBe(500);
  expect(lacking.log).toContain("Service not found: t/Key");
});

it("names the field when what is left of a sensitive output does not encode", async () => {
  const token = Schema.optionalKey(Brick.Sensitive(Schema.String));
  const { status, log } = await callOf({
    output: Schema.Struct({ id: Schema.String, secret: token }).pipe(
      Schema.decodeTo(
        Schema.Struct({ id: Schema.String, token }),
        SchemaTransformation.transform<any, any>({
          decode: ({ id, secret }) => ({ id, token: secret }),
          encode: ({ id, token }) => ({ id: token && id, secret: token }),
        }),
      ),
    ) as any,
    execute: () => Effect.succeed({ id: "a", token: KEY }),
  });
  expect(status).toBe(500);
  expect(log).toContain("/id: Expected string");
  expect(log).not.toContain(KEY);
});
