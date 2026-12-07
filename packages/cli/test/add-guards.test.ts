import { afterAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  addIn,
  BASE,
  fixture,
  OPTIONS_ENTRY,
  planIn,
  read,
  refuses,
  RESOURCE,
  S,
  WITH_STORAGE,
} from "./add-helpers";
import { code } from "../src/source-edit";

const { app, check, typecheck, cleanup } = fixture();

afterAll(cleanup);

const SECONDS = 1000;

describe("brick add refuses what would not build, and writes nothing", () => {
  it(
    "rejects a reserved word as a name",
    async () => {
      const root = await app();
      for (const [kind, name] of [
        ["action", "delete"],
        ["action", "import"],
        ["action", "new"],
        ["service", "default"],
        ["listener", "class"],
        ["socket", "function"],
      ] as const)
        await refuses(root, "reserved word", kind, name);
    },
    30 * SECONDS,
  );

  it(
    "rejects a name the template imports, which the new constant would shadow",
    async () => {
      const root = await app();
      await addIn(root, "resource", "order");
      await refuses(root, `"orders" is`, "resource", "orders");
      await refuses(root, `"orders" is`, "action", "orders");
      await refuses(root, `"Workflow" is`, "workflow", "workflow");
      await refuses(root, `"Activity" is`, "workflow", "activity");
      await refuses(root, `"Effect" is`, "workflow", "effect");
      await refuses(root, `"crud" is`, "resource", "crud");
      await refuses(root, `"expect" is`, "action", "expect");
      await refuses(root, `"order" is`, "action", "order", {
        resource: "order",
      });
      await refuses(root, `"database" is`, "service", "database", {
        db: "sqlite",
      });
    },
    30 * SECONDS,
  );

  it(
    "refuses a name the entry or the service file already binds, with another meaning",
    async () => {
      const taken = await app({
        "src/app.ts": `${read(await app(), "src/app.ts")}\nconst billing = 1;\nexport { billing };\n`,
      });
      await refuses(taken, `"billing" is already`, "service", "billing");
      await rm(taken, { recursive: true });
      const imported = await app({
        "src/app.ts": `import { billing } from "./elsewhere";\n${read(await app(), "src/app.ts")}`,
      });
      await refuses(imported, `"billing" is already`, "service", "billing");
      await rm(imported, { recursive: true });
      const table = await app();
      await Bun.write(
        join(table, `${S}/orders.service.ts`),
        `const orderTable = 1;\n${read(table, `${S}/orders.service.ts`)}`,
      );
      await refuses(table, `"orderTable" is already`, "resource", "order");
    },
    30 * SECONDS,
  );

  it(
    "is idempotent when its own registration is already there (a partial undo)",
    async () => {
      const root = await app();
      await addIn(root, "service", "billing");
      await Bun.$`rm -rf ${join(root, "src/services/billing")}`;
      expect(read(root, "src/app.ts")).toContain("services: [orders, billing]");
      await addIn(root, "service", "billing");
      const entry = read(root, "src/app.ts");
      expect(entry).toContain("services: [orders, billing],");
      expect(entry.match(/import \{ billing \}/g)).toHaveLength(1);
      await check(root);
    },
    60 * SECONDS,
  );

  it(
    "rejects an --on that is not an event name",
    async () => {
      const root = await app();
      await refuses(root, "event name", "listener", "hear", {
        on: `orders.shipped", evil: "`,
      });
      await refuses(root, "event name", "listener", "hear", {
        on: "has space",
      });
      await addIn(root, "listener", "hear-ship", { on: "orders.shipped" });
      await addIn(root, "listener", "hear-all", { on: "orders.*" });
      expect(read(root, `${S}/listeners/hear-all.listener.ts`)).toContain(
        `on: "orders.*"`,
      );
    },
    30 * SECONDS,
  );
});

describe("brick add wires what brick new writes", () => {
  it(
    "adds to the constant that brick(appOptions) takes",
    async () => {
      const root = await app({ "src/app.ts": OPTIONS_ENTRY });
      await addIn(root, "service", "billing");
      await addIn(root, "listener", "hear", { service: "billing" });
      const entry = read(root, "src/app.ts");
      expect(entry).toContain("services: [orders, billing]");
      expect(entry).toContain("events: { listeners: [hear] }");
      expect(entry).toContain("export default brick(appOptions);");
      await check(root);
    },
    60 * SECONDS,
  );

  it(
    "prints the line to add when brick( appears twice",
    async () => {
      const twice = `${read(await app(), "src/app.ts")}\nexport const other = brick({ services: [] });\n`;
      const root = await app({ "src/app.ts": twice });
      const plan = await planIn(root, "service", "billing");
      expect(plan.edits[0]!.after).toBeUndefined();
      expect(plan.edits[0]!.hint).toContain("add import { billing }");
    },
    30 * SECONDS,
  );
});

describe("brick add writes a project that passes lint, tsc and bun test", () => {
  it(
    "does not assume a status column or a string id",
    async () => {
      const root = await app();
      await addIn(root, "resource", "order");
      await Bun.write(
        join(root, `${RESOURCE}/order.table.ts`),
        `import { integer, sqliteTable } from "drizzle-orm/sqlite-core";

export const orderTable = sqliteTable("order", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  total: integer("total").notNull().default(0),
});
`,
      );
      await Bun.write(
        join(root, `${RESOURCE}/order.resource.ts`),
        `import { orders } from "../../orders.service";
import { orderTable } from "./order.table";

export const order = orders.resource({
  name: "order",
  table: orderTable,
});
`,
      );
      await addIn(root, "action", "archive", { resource: "order" });
      await addIn(root, "command", "ship", { resource: "order" });
      expect(read(root, `${RESOURCE}/commands/ship.command.ts`)).not.toContain(
        "status",
      );
      expect(read(root, `${RESOURCE}/actions/archive.action.ts`)).not.toContain(
        "row.id",
      );
      await check(root);
    },
    60 * SECONDS,
  );

  it(
    "denies a new command until the caller is checked",
    async () => {
      const root = await app();
      await addIn(root, "resource", "order");
      await addIn(root, "command", "ship", { resource: "order" });
      const command = read(root, `${RESOURCE}/commands/ship.command.ts`);
      expect(command).toContain("Forbidden");
      expect(command).toContain(`access: "public"`);
      expect(command).not.toContain("scope:");
      const test = read(root, `${RESOURCE}/commands/ship.test.ts`);
      expect(test).toContain("{} as Parameters<typeof ship.decide>[0]");
      expect(test).not.toContain("as never");
      await check(root);
    },
    60 * SECONDS,
  );

  it(
    "gives a public action a rate limit when the app has a storage, and lint says nothing",
    async () => {
      const root = await app(WITH_STORAGE);
      await addIn(root, "resource", "order");
      await addIn(root, "action", "ping2");
      await addIn(root, "action", "archive", { resource: "order" });
      await addIn(root, "command", "ship", { resource: "order" });
      // The service has no middleware: the action says it is open, which lint asks for.
      expect(read(root, `${S}/actions/ping2.action.ts`)).toContain(
        "  public: true,\n",
      );
      for (const file of [
        `${S}/actions/ping2.action.ts`,
        `${RESOURCE}/actions/archive.action.ts`,
      ])
        expect(read(root, file)).toContain(
          `rateLimit: [{ per: "ip", max: 60, windowMs: 60_000 }]`,
        );
      await check(root);
    },
    60 * SECONDS,
  );

  it(
    "gives a public tool a guard that refuses, because a tool takes no rateLimit",
    async () => {
      const root = await app(WITH_STORAGE);
      await addIn(root, "tool", "findOrder");
      const tool = read(root, `${S}/tools/find-order.tool.ts`);
      expect(tool).toContain("guard: () => Effect.fail(new Forbidden(");
      expect(tool).not.toContain("rateLimit:");
      await check(root);
    },
    60 * SECONDS,
  );

  it(
    "says to add a storage and a rate limit when the app has none",
    async () => {
      const root = await app();
      const plan = await planIn(root, "action", "ping2");
      expect(read(root, "src/app.ts")).not.toContain("storage");
      expect(plan.writes[0]!.source).not.toContain("rateLimit");
      expect(plan.writes[0]!.source).toContain("  public: true,\n");
      expect(plan.notes.join("\n")).toMatch(/storage.*rateLimit/s);
      const tool = await planIn(root, "tool", "findOrder");
      expect(tool.notes.join("\n")).toMatch(/guard.*rateLimit/s);
    },
    30 * SECONDS,
  );

  it(
    "names an acronym the way the lint rules read it",
    async () => {
      const root = await app();
      await addIn(root, "action", "HTTPServer");
      await addIn(root, "action", "ID");
      expect(read(root, `${S}/actions/http-server.action.ts`)).toContain(
        `name: "httpServer"`,
      );
      expect(existsSync(join(root, `${S}/actions/id.action.ts`))).toBe(true);
      await check(root);
    },
    60 * SECONDS,
  );

  it(
    "leaves a todo test when the middleware is a shorthand property",
    async () => {
      const root = await app({
        [`${S}/orders.service.ts`]: `import { defineService, defineMiddleware as guard } from "@brickkit/core";
import { Context, Effect } from "effect";

export class Actor extends Context.Service<Actor, { readonly id: string }>()("app/Actor") {}

const middleware = [
  guard({
    provides: Actor,
    resolve: () => Effect.succeed({ id: "u1" }),
    identity: (user) => ({ id: user.id }),
  }),
];

export const orders = defineService("orders", { middleware });
`,
        [`${S}/actions/ping.action.ts`]: null,
        [`${S}/actions/ping.test.ts`]: null,
      });
      await addIn(root, "action", "getSummary");
      expect(read(root, `${S}/actions/get-summary.test.ts`)).toContain(
        "it.todo(",
      );
      expect(read(root, `${S}/actions/get-summary.test.ts`)).toContain(
        "assert",
      );
    },
    30 * SECONDS,
  );

  it(
    "leaves a todo test, not a live database test, for a Postgres record action",
    async () => {
      const root = await app({
        [`${S}/orders.service.ts`]: `import { defineDatabase, defineService } from "@brickkit/core";

const database = defineDatabase({
  postgres: "postgres://localhost:5432/orders",
  tables: {},
});

export const orders = defineService("orders", { database });
`,
        [`${S}/actions/ping.action.ts`]: null,
        [`${S}/actions/ping.test.ts`]: null,
      });
      await addIn(root, "resource", "order");
      await addIn(root, "action", "archive", { resource: "order" });
      const test = read(root, `${RESOURCE}/actions/archive.test.ts`);
      expect(test).toContain("it.todo(");
      expect(test).not.toContain("syncSchema");
      const plan = await planIn(root, "action", "archive2", {
        resource: "order",
      });
      expect(plan.notes.join("\n")).toContain("Postgres");
      await check(root);
    },
    60 * SECONDS,
  );
});

const ENTRY = BASE["src/app.ts"]!;
const SERVICE_FILE = `${S}/orders.service.ts`;
const TABLE = `${RESOURCE}/order.table.ts`;

/** A service whose database sits in its own file, the way a larger app lays it out. */
const databaseInOwnFile = (dialect: "sqlite" | "postgres") => ({
  [SERVICE_FILE]: `import { defineService } from "@brickkit/core";
import { database } from "./database";

export const orders = defineService("orders", { database });
`,
  [`${S}/database.ts`]: `import { defineDatabase } from "@brickkit/core";

export const database = defineDatabase({
  ${dialect === "postgres" ? `postgres: "postgres://localhost:5432/orders"` : `sqlite: ":memory:"`},
  tables: {},
});
`,
  [`${S}/actions/ping.action.ts`]: null,
  [`${S}/actions/ping.test.ts`]: null,
});

describe("brick add reads code, not comments, and refuses what it cannot make pass", () => {
  it(
    "does not take an import in a block comment for an import",
    async () => {
      const comment = `/*\nimport { billing } from "./services/billing/billing.service";\n*/\n`;
      const root = await app({ "src/app.ts": comment + ENTRY });
      await addIn(root, "service", "billing");
      const entry = read(root, "src/app.ts");
      expect(code(entry)).toContain(`import { billing } from`);
      expect(entry).toContain("services: [orders, billing]");
      // The import is not put inside a comment that sits after the real ones.
      const later = await app({
        "src/app.ts": ENTRY.replace(
          "export default",
          `/*\nimport { old } from "./old";\n*/\nexport default`,
        ),
      });
      await addIn(later, "service", "billing");
      expect(code(read(later, "src/app.ts"))).toContain(
        `import { billing } from`,
      );
      await check(later);
    },
    60 * SECONDS,
  );

  it(
    "runs a record action named error",
    async () => {
      const root = await app();
      await addIn(root, "resource", "order");
      await addIn(root, "action", "error", { resource: "order" });
      await check(root);
    },
    60 * SECONDS,
  );

  it(
    "refuses a name that a file of the template imports, as storage and its driver",
    async () => {
      const root = await app();
      await refuses(root, `"memory" is`, "action", "memory");
      await refuses(root, `"defineStorage" is`, "action", "defineStorage");
    },
    30 * SECONDS,
  );

  it(
    "refuses a name that another kind of this service or resource already has",
    async () => {
      const root = await app();
      await addIn(root, "resource", "order");
      await addIn(root, "action", "ship", { resource: "order" });
      await refuses(root, `"ship" is already`, "command", "ship", {
        resource: "order",
      });
      await addIn(root, "command", "pack", { resource: "order" });
      await refuses(root, `"pack" is already`, "action", "pack", {
        resource: "order",
      });
      await addIn(root, "action", "sync");
      await refuses(root, `"sync" is already`, "webhook", "sync");
      await addIn(root, "webhook", "stripe");
      await refuses(root, `"stripe" is already`, "action", "stripe");
      await addIn(root, "tool", "find");
      await refuses(root, `"find" is already`, "action", "find");
      // Another resource's `ship` is its own name.
      await addIn(root, "resource", "parcel");
      await addIn(root, "action", "ship", { resource: "parcel" });
    },
    60 * SECONDS,
  );

  const resourceFile = (
    table: string,
  ) => `import { orders } from "../../orders.service";
${table}

export const order = orders.resource({
  name: "order",
  table: ${table.includes(" as ") ? "table" : "orderTable"},
});
`;

  it(
    "tests a numeric id only when the table and its id column were both read",
    async () => {
      // The callback spelling of a column: not read, so the test is a todo.
      const callback = await app();
      await addIn(callback, "resource", "order");
      await Bun.write(
        join(callback, TABLE),
        `import { sqliteTable } from "drizzle-orm/sqlite-core";

export const orderTable = sqliteTable("order", (t) => ({
  id: t.integer().primaryKey({ autoIncrement: true }),
  total: t.integer().notNull().default(0),
}));
`,
      );
      await Bun.write(
        join(callback, `${RESOURCE}/order.resource.ts`),
        resourceFile(`import { orderTable } from "./order.table";`),
      );
      await addIn(callback, "action", "archive", { resource: "order" });
      const todo = read(callback, `${RESOURCE}/actions/archive.test.ts`);
      expect(todo).toContain("it.todo(");
      expect(todo).not.toContain("missing");
      await check(callback);
      // An aliased import of the table, and the plain spelling of the column: read, so the test runs with a number.
      const aliased = await app();
      await addIn(aliased, "resource", "order");
      await Bun.write(
        join(aliased, TABLE),
        `import { integer, sqliteTable } from "drizzle-orm/sqlite-core";

export const orderTable = sqliteTable("order", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  total: integer("total").notNull().default(0),
});
`,
      );
      await Bun.write(
        join(aliased, `${RESOURCE}/order.resource.ts`),
        resourceFile(`import { orderTable as table } from "./order.table";`),
      );
      await addIn(aliased, "action", "archive", { resource: "order" });
      expect(read(aliased, `${RESOURCE}/actions/archive.test.ts`)).toContain(
        "{ id: 0 }",
      );
      await check(aliased);
    },
    120 * SECONDS,
  );

  it(
    "writes a Postgres table, and a todo test, for a database in its own file",
    async () => {
      const root = await app(databaseInOwnFile("postgres"));
      await addIn(root, "resource", "order");
      expect(read(root, TABLE)).toContain("pgTable");
      await addIn(root, "action", "archive", { resource: "order" });
      const test = read(root, `${RESOURCE}/actions/archive.test.ts`);
      expect(test).toContain("it.todo(");
      expect(test).not.toContain("syncSchema");
      await check(root);
    },
    60 * SECONDS,
  );

  it(
    "writes a todo test when the resource's table is not in the service's database",
    async () => {
      const root = await app(databaseInOwnFile("sqlite"));
      await addIn(root, "resource", "order");
      expect(read(root, TABLE)).toContain("sqliteTable");
      const plan = await planIn(root, "action", "archive", {
        resource: "order",
      });
      expect(plan.notes.join("\n")).toContain("database");
      await addIn(root, "action", "archive", { resource: "order" });
      const test = read(root, `${RESOURCE}/actions/archive.test.ts`);
      expect(test).toContain("it.todo(");
      expect(test).not.toContain("syncSchema");
      await check(root);
    },
    60 * SECONDS,
  );

  it(
    "does not take the word middleware in a comment for middleware",
    async () => {
      const root = await app({
        ...WITH_STORAGE,
        [SERVICE_FILE]: `// No middleware yet.\n${BASE[SERVICE_FILE]}`,
      });
      await addIn(root, "action", "ping2");
      expect(read(root, `${S}/actions/ping2.action.ts`)).toContain(
        "rateLimit:",
      );
      expect(read(root, `${S}/actions/ping2.test.ts`)).not.toContain("todo");
      await addIn(root, "tool", "findOrder");
      expect(read(root, `${S}/tools/find-order.tool.ts`)).toContain(
        "Forbidden",
      );
      await check(root);
    },
    60 * SECONDS,
  );

  it("typechecks every app above with tsc --noEmit", typecheck, 180 * SECONDS);
});
