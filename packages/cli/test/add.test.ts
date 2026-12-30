import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  add,
  addIn,
  BASE,
  fixture,
  ON_POSTGRES,
  planIn,
  read,
  refuses,
  S,
} from "./add-helpers";
import { runCli } from "./helpers";

setDefaultTimeout(60_000); // The tests start processes.

const { app, check, typecheck, cleanup } = fixture();

afterAll(cleanup);

const SECONDS = 1000;

describe("brick add", () => {
  it("builds an app from a new service, then everything on it", async () => {
    const root = await app();
    const shop = { service: "shop" };
    await addIn(root, "service", "shop", { db: "sqlite" });
    await addIn(root, "resource", "cart", shop);
    await addIn(root, "action", "checkout", shop);
    await addIn(root, "command", "empty", { ...shop, resource: "cart" });
    await addIn(root, "listener", "on-checkout", shop);
    await addIn(root, "schedule", "sweep-carts", shop);
    const entry = read(root, "src/app.ts");
    expect(entry).toContain(
      `import { shop } from "./services/shop/shop.service";`,
    );
    expect(entry).toContain("services: [orders, shop]");
    expect(entry).not.toContain("onCheckout");
    expect(read(root, "src/services/shop/shop.service.ts")).toContain(
      "tables: { cart: cartTable }",
    );
    await check(root);
  });

  it("names a definition the way the lint rules read it", async () => {
    const root = await app();
    await addIn(root, "action", "Get_Summary");
    expect(read(root, `${S}/actions/get-summary.action.ts`)).toContain(
      `name: "getSummary"`,
    );
    await check(root);
  });

  it("picks the only service, and asks for one among several", async () => {
    const root = await app();
    expect((await add(root, "action", "ping2")).code).toBe(0);
    await add(root, "service", "billing");
    const ambiguous = await add(root, "action", "charge");
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.stderr).toContain(
      "more than one service (billing, orders); pick one with --service <name>",
    );
    expect(
      (await add(root, "action", "charge", "--service", "billing")).code,
    ).toBe(0);
    const unknown = await add(root, "action", "charge", "--service", "nope");
    expect(unknown.stderr).toContain(`no service "nope"`);
  });

  it("refuses to overwrite a file, and writes nothing", async () => {
    const root = await app();
    await add(root, "resource", "order");
    const before = read(root, S + "/orders.service.ts");
    const again = await add(root, "resource", "order");
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("already exists");
    expect(read(root, S + "/orders.service.ts")).toBe(before);
    const clash = await add(root, "action", "ping");
    expect(clash.code).toBe(1);
    expect(clash.stderr).toContain(
      `${S}/actions/ping.action.ts already exists`,
    );
    expect(existsSync(join(root, `${S}/actions/ping.test.ts`))).toBe(true);
  });

  it("--dry-run prints the files and the wiring and writes nothing", async () => {
    const root = await app();
    const app0 = read(root, "src/app.ts");
    const result = await add(root, "service", "billing", "--dry-run");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      "would create src/services/billing/billing.service.ts",
    );
    expect(result.stdout).toContain(`Brick.Service("billing")`);
    expect(result.stdout).toContain("would update src/app.ts");
    expect(result.stdout).toContain("+ import { billing }");
    expect(existsSync(join(root, "src/services/billing"))).toBe(false);
    expect(read(root, "src/app.ts")).toBe(app0);
  });

  it("writes the file and prints the line to add when it cannot wire the app", async () => {
    const odd = `import * as Brick from "@brickkit/core";
import "../_brick/services.gen";
import { orders } from "./services/orders/orders.service";

const config = () => ({ services: [orders], requestLogging: false });

export default Brick.App(config());
`;
    const root = await app({ "src/app.ts": odd });
    const result = await add(root, "service", "billing");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      "add this yourself: In src/app.ts, add import { billing } from",
    );
    expect(read(root, "src/app.ts")).toBe(odd);
    expect(
      existsSync(join(root, "src/services/billing/billing.service.ts")),
    ).toBe(true);
  });

  it("says that the host of the config cannot run a schedule", async () => {
    const root = await app({
      "brick.config.ts": `export default { host: "vercel" };\n`,
    });
    expect((await add(root, "schedule", "cleanup")).stdout).toContain(
      "note: Brick: the schedule 'orders.cleanup' would never run on Vercel: a function stops between requests, so nothing starts it.",
    );
  });

  it("suggests a storage that the host of the config takes", async () => {
    const root = await app({
      "brick.config.ts": `export default { host: "vercel" };\n`,
    });
    for (const [kind, name] of [
      ["action", "charge"],
      ["webhook", "paid"],
    ] as const) {
      const { stdout } = await add(root, kind, name);
      expect(stdout).toContain("driver: Brick.redis()");
      expect(stdout).not.toContain("Brick.memory()");
    }
  });

  it("suggests no storage on Cloudflare, where the deploy gives one", async () => {
    const root = await app({
      "brick.config.ts": `export default { host: "cloudflare" };\n`,
    });
    const { stdout } = await add(root, "action", "charge");
    expect(stdout).toContain("is public: add rateLimit: [");
    expect(stdout).not.toContain("Storage(");
    expect((await add(root, "workflow", "refund")).stdout).toContain(
      "may register workflows in its own layer",
    );
    expect((await add(root, "webhook", "paid")).stdout).not.toContain(
      "Storage(",
    );
  });

  it("finds the broker in what the entry imports", async () => {
    const root = await app({
      "brick.config.ts": `export default { host: "vercel" };\n`,
      "src/sockets.ts": `import { redisBroker } from "@brickkit/sockets";
export const sockets = { broker: redisBroker() };
`,
      "src/app.ts": `import * as Brick from "@brickkit/core";
import "../_brick/services.gen";
import { orders } from "./services/orders/orders.service";
import { sockets } from "./sockets";

export default Brick.App({ services: [orders], sockets });
`,
    });
    const { stdout } = await add(root, "socket", "live");
    expect(stdout).toContain("closes when the function");
    expect(stdout).not.toContain("reaches only the clients of one instance");
  });

  it("says what a kind still needs", async () => {
    const root = await app({
      "src/services/orders/orders.service.ts": `import * as Brick from "@brickkit/core";

export const orders = Brick.Service("orders");
`,
    });
    const listener = await add(root, "listener", "send-receipt");
    expect(listener.stdout).toContain("Events need an outbox");
    const resource = await add(root, "resource", "order");
    expect(resource.stdout).toContain(
      "add this yourself: In src/services/orders/orders.service.ts",
    );
    expect((await add(root, "workflow", "refund")).stdout).toContain(
      "workflowEngine",
    );
    expect((await add(root, "webhook", "paymentEvents")).stdout).toContain(
      "PAYMENT_EVENTS_WEBHOOK_SECRET",
    );
    expect((await add(root, "tool", "findOrder")).stdout).toContain(
      "mount an MCP endpoint",
    );
    // The resource does not typecheck until its service has the database it asks for.
    await rm(root, { recursive: true });
  });

  it("finds a database outside the services folder through the app's imports", async () => {
    const database = `import * as Brick from "@brickkit/core";
import { scheduleTable } from "@brickkit/schedules";

export const database = Brick.Database("main", {
  sqlite: ":memory:",
  tables: { outbox: Brick.outboxTable("sqlite"), schedules: scheduleTable("sqlite") },
});
`;
    const service = (from: string) => `import * as Brick from "@brickkit/core";
import { database } from "${from}";

export const orders = Brick.Service("orders", { database });
`;
    const root = await app({
      "src/db/main.ts": database,
      "src/database.ts": `export { database } from "./db/main";\n`,
      [`${S}/orders.service.ts`]: service("../../database"),
    });
    await addIn(root, "schedule", "nightly");
    expect((await planIn(root, "listener", "notify")).notes).toEqual([]);
    await addIn(root, "listener", "notify");
    await check(root);

    const aliased = await app({
      "tsconfig.json": `{ "extends": "../tsconfig.json", "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }\n`,
      "src/database.ts": database,
      [`${S}/orders.service.ts`]: service("@/database"),
    });
    expect((await planIn(aliased, "schedule", "nightly")).notes).toEqual([]);
    // The apps' shared tsc run has no such path.
    await rm(aliased, { recursive: true });

    // A database that only a test or a script makes is not the app's.
    const unused = {
      "src/database.ts": database,
      "test/seed.ts": `export { database } from "../src/database";\n`,
      [`${S}/orders.test.ts`]: `import "../../database";\n`,
      [`${S}/orders.service.ts`]: `import * as Brick from "@brickkit/core";

export const orders = Brick.Service("orders");
`,
    };
    await refuses(
      await app(unused),
      "no database in this app has one",
      "schedule",
      "nightly",
    );
  });

  it("refuses a schedule for a service whose constant is `schedule`", async () => {
    const root = await app({
      "src/services/schedule/schedule.service.ts": `import * as Brick from "@brickkit/core";
import { scheduleTable } from "@brickkit/schedules";

export const schedule = Brick.Service("schedule", {
  database: Brick.Database("schedule", {
    sqlite: ":memory:",
    tables: { schedules: scheduleTable("sqlite") },
  }),
});
`,
    });
    await refuses(
      root,
      `the service constant "schedule" has the name of an import`,
      "schedule",
      "nightly",
      {
        service: "schedule",
      },
    );
  });

  it("refuses a workflow with the name of an import of its file", async () => {
    const root = await app();
    for (const name of ["workflow", "activity"])
      await refuses(root, "is already a name in the file", "workflow", name);
  });

  it("rejects what it cannot place", async () => {
    const root = await app();
    expect((await add(root, "gizmo", "x")).stderr).toContain(
      `unknown kind "gizmo"`,
    );
    expect((await add(root, "action", "9lives")).stderr).toContain(
      "is not a name",
    );
    expect((await add(root, "command", "ship")).stderr).toContain(
      "a command belongs to a resource",
    );
    expect((await add(root, "action", "x", "--on", "e")).stderr).toContain(
      "--on applies to listener only",
    );
    expect(
      (await add(root, "service", "x", "--service", "orders")).stderr,
    ).toContain("--service does not apply");
    expect(
      (await add(root, "service", "x", "--db", "postgres")).stderr,
    ).toContain("--db postgres is not scaffolded");
  });

  it("is checked by a lint that does catch a misplaced file", async () => {
    const root = await app();
    await Bun.write(
      join(root, `${S}/get-summary.action.ts`),
      read(root, `${S}/actions/ping.action.ts`)
        .replace(/ping/g, "getSummary")
        .replace("../orders.service", "./orders.service"),
    );
    const lint = await runCli(["lint"], { cwd: root });
    expect(lint.stderr).toBe("");
    expect(lint.stdout).toContain("brick/kind-folders");
    expect(lint.code).toBe(1);
  });

  it("leaves a todo test, and no lint warning, for a service with middleware", async () => {
    const root = await app({
      [`${S}/orders.service.ts`]: `import * as Brick from "@brickkit/core";
import { Context, Effect } from "effect";

export class Actor extends Context.Service<Actor, { readonly id: string }>()("app/Actor") {}

const Authenticated = Brick.Middleware({
  provides: Actor,
  resolve: () => Effect.succeed({ id: "u1" }),
  identity: (user) => ({ id: user.id }),
});

export const orders = Brick.Service("orders", { middleware: [Authenticated] });
`,
      // The middleware protects it: no public, so no rateLimit is due.
      [`${S}/actions/ping.action.ts`]: BASE[
        `${S}/actions/ping.action.ts`
      ]!.replace("  public: true,\n", ""),
      [`${S}/actions/ping.test.ts`]: "export {};\n",
    });
    const result = await add(root, "action", "getSummary");
    expect(result.stdout).toContain("test for getSummary is a todo");
    expect(read(root, `${S}/actions/get-summary.test.ts`)).toContain(
      "it.todo(",
    );
    // The middleware protects it: the action is not marked public.
    expect(read(root, `${S}/actions/get-summary.action.ts`)).not.toContain(
      "public",
    );
    await check(root);
    const lint = await runCli(["lint"], { cwd: root });
    expect(lint.stdout).toContain("No lint problems");
  });

  it("writes a pg table for a Postgres service", async () => {
    const root = await app(ON_POSTGRES);
    await addIn(root, "resource", "order-item");
    const table = read(root, `${S}/resources/order-item/order-item.table.ts`);
    expect(table).toContain(`pgTable("orderItem"`);
    expect(read(root, `${S}/orders.service.ts`)).toContain(
      "tables: { orderItem: orderItemTable }",
    );
    const lint = await runCli(["lint"], { cwd: root });
    expect(lint.stdout).toContain("No lint problems");
  });

  it("typechecks every app above with tsc --noEmit", typecheck, 180 * SECONDS);
});
