import { afterAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  addIn,
  fixture,
  OPTIONS_ENTRY,
  planIn,
  read,
  refuses,
  RESOURCE,
  S,
  WITH_STORAGE,
} from "./add-helpers";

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
      expect(command).not.toContain(`access: "public"`);
      expect(read(root, `${RESOURCE}/commands/ship.test.ts`)).not.toContain(
        "as unknown as",
      );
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
        [`${S}/orders.service.ts`]: `import { defineService, middleware as guard } from "@brickkit/core";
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

  it("typechecks every app above with tsc --noEmit", typecheck, 180 * SECONDS);
});
