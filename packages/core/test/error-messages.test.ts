/* oxlint-disable require-yield -- a handler that forgets its yield* is what one test is about */
import { expect, it, spyOn } from "bun:test";
import { SQL } from "bun";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Schema } from "effect";
import * as Brick from "../src";
import { postJson, track } from "./helpers";

/** Calls the action that `config` makes, and gives its answer and what the server logged. */
async function callOf(config: object) {
  const service = Brick.Service("shop");
  // `any`: TypeScript refuses these mistakes, and a cast or a JavaScript file does not.
  service.action({ name: "sell", public: true, ...config } as any);
  const app = track(Brick.App({ services: [service], requestLogging: false }));
  const lines: string[] = [];
  const log = spyOn(console, "error").mockImplementation((...args) => {
    lines.push(args.map((arg) => Bun.inspect(arg)).join(" "));
  });
  try {
    const response = await postJson(app, "/api/shop/sell");
    return {
      status: response.status,
      body: await response.text(),
      log: lines.join("\n"),
    };
  } finally {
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
    const { status, log } = await callOf({
      execute: async () => {
        throw new Error("no stock");
      },
    });
    await Bun.sleep(5);
    expect(status).toBe(500);
    expect(log).toContain("returned a Promise");
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", note);
  }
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
