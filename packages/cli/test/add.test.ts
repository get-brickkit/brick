import { afterAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { add, addIn, BASE, fixture, read, RESOURCE, S } from "./add-helpers";
import { runCli } from "./helpers";

const { app, check, typecheck, cleanup } = fixture();

afterAll(cleanup);

const SECONDS = 1000;

describe("brick add", () => {
  it(
    "adds a record action to a resource",
    async () => {
      const root = await app();
      await addIn(root, "resource", "order");
      await addIn(root, "action", "archive", { resource: "order" });
      expect(
        existsSync(join(root, `${RESOURCE}/actions/archive.action.ts`)),
      ).toBe(true);
      await check(root);
    },
    60 * SECONDS,
  );

  it(
    "builds an app from a new service, then everything on it",
    async () => {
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
      expect(entry).toContain("listeners: [onCheckout]");
      expect(entry).toContain("schedules: [sweepCarts]");
      expect(read(root, "src/services/shop/shop.service.ts")).toContain(
        "tables: { cart: cartTable }",
      );
      await check(root);
    },
    60 * SECONDS,
  );

  it(
    "names a definition the way the lint rules read it",
    async () => {
      const root = await app();
      await addIn(root, "action", "Get_Summary");
      expect(read(root, `${S}/actions/get-summary.action.ts`)).toContain(
        `name: "getSummary"`,
      );
      await check(root);
    },
    60 * SECONDS,
  );

  it(
    "picks the only service, and asks for one among several",
    async () => {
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
    },
    60 * SECONDS,
  );

  it(
    "refuses to overwrite a file, and writes nothing",
    async () => {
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
    },
    60 * SECONDS,
  );

  it(
    "--dry-run prints the files and the wiring and writes nothing",
    async () => {
      const root = await app();
      const app0 = read(root, "src/app.ts");
      const result = await add(root, "listener", "send-receipt", "--dry-run");
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(
        `would create ${S}/listeners/send-receipt.listener.ts`,
      );
      expect(result.stdout).toContain(`name: "send-receipt"`);
      expect(result.stdout).toContain("would update src/app.ts");
      expect(result.stdout).toContain("+ import { sendReceipt }");
      expect(existsSync(join(root, `${S}/listeners`))).toBe(false);
      expect(read(root, "src/app.ts")).toBe(app0);
    },
    60 * SECONDS,
  );

  it(
    "writes the file and prints the line to add when it cannot wire the app",
    async () => {
      const odd = `import { brick } from "@brickkit/core";
import "../_brick/services.gen";
import { orders } from "./services/orders/orders.service";

const config = () => ({ services: [orders], requestLogging: false });

export default brick(config());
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
    },
    60 * SECONDS,
  );

  it(
    "says what a kind still needs",
    async () => {
      const root = await app({
        "src/services/orders/orders.service.ts": `import { defineService } from "@brickkit/core";

export const orders = defineService("orders");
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
    },
    60 * SECONDS,
  );

  it(
    "rejects what it cannot place",
    async () => {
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
    },
    60 * SECONDS,
  );

  it(
    "is checked by a lint that does catch a misplaced file",
    async () => {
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
    },
    60 * SECONDS,
  );

  it(
    "leaves a todo test, and no lint warning, for a service with middleware",
    async () => {
      const root = await app({
        [`${S}/orders.service.ts`]: `import { defineService, defineMiddleware } from "@brickkit/core";
import { Context, Effect } from "effect";

export class Actor extends Context.Service<Actor, { readonly id: string }>()("app/Actor") {}

const Authenticated = defineMiddleware({
  provides: Actor,
  resolve: () => Effect.succeed({ id: "u1" }),
  identity: (user) => ({ id: user.id }),
});

export const orders = defineService("orders", { middleware: [Authenticated] });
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
    },
    60 * SECONDS,
  );

  it(
    "writes a pg table for a Postgres service",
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
      await addIn(root, "resource", "order-item");
      const table = read(root, `${S}/resources/order-item/order-item.table.ts`);
      expect(table).toContain(`pgTable("orderItem"`);
      expect(read(root, `${S}/orders.service.ts`)).toContain(
        "tables: { orderItem: orderItemTable }",
      );
      const lint = await runCli(["lint"], { cwd: root });
      expect(lint.stdout).toContain("No lint problems");
    },
    60 * SECONDS,
  );

  it("typechecks every app above with tsc --noEmit", typecheck, 180 * SECONDS);
});
