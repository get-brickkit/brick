import { describe, expect, it } from "bun:test";
import * as effect from "@brickkit/effect";
import { DEFINE_FUNCTIONS } from "../../src/lint/ast";
import { rules } from "../../src/lint/presets";
import { lintCases, type Case } from "./helpers";

const S = "src/services";
const action = (name: string, extra = "") =>
  `import { orders } from "../orders.service";\nexport default orders.action({ name: "${name}", input: Schema.Struct({}), output: Schema.Struct({})${extra}, execute: () => Effect.succeed({}) });\n`;

const CASES: Record<string, Case[]> = {
  "one-action-per-file": [
    {
      file: `${S}/orders/actions/get-summary.action.ts`,
      code: action("getSummary"),
      errors: 0,
    },
    {
      file: `${S}/orders/actions/two.action.ts`,
      code: action("a") + `orders.action({ name: "b" });\n`,
      errors: 1,
    },
    {
      file: `${S}/orders/actions/none.action.ts`,
      code: "export {};\n",
      errors: 1,
    },
    {
      file: `${S}/orders/orders.service.ts`,
      code: `orders.action({ name: "x" });\n`,
      errors: 1,
    },
    {
      file: `${S}/orders/actions/get-summary.test.ts`,
      code: action("a") + `orders.action({ name: "b" });\n`,
      errors: 0,
    },
  ],
  "file-suffixes": [
    {
      file: `${S}/orders/orders.service.ts`,
      code: `export const orders = defineService("orders", {});\n`,
      errors: 0,
    },
    {
      file: `${S}/orders/resources/order/order.resource.ts`,
      code: `export const order = orders.resource({ name: "order", table });\nexport const items = sqliteTable("items", {});\n`,
      errors: 0,
    },
    {
      file: "src/app.ts",
      code: `const s = defineService("orders");\norders.tool({ name: "find" });\n`,
      errors: 2,
    },
    {
      file: `${S}/orders/orders.events.ts`,
      code: `export const t = pgTable("outbox", {});\n`,
      errors: 1,
    },
    {
      file: `${S}/orders/webhooks/stripe.webhook.ts`,
      code: `orders.webhook({ name: "stripe", verify, input: Schema.Struct({}), execute: () => Effect.succeed({}) });\n`,
      errors: 0,
    },
    {
      file: "src/hooks.ts",
      code: `orders.webhook({ name: "stripe", verify, input: Schema.Struct({}), execute: () => Effect.succeed({}) });\n`,
      errors: 1,
    },
  ],
  "kind-folders": [
    { file: `${S}/orders/orders.service.ts`, code: "export {};\n", errors: 0 },
    {
      file: `${S}/orders/actions/get-summary.action.ts`,
      code: "export {};\n",
      errors: 0,
    },
    {
      file: `${S}/orders/resources/order/order.table.ts`,
      code: "export {};\n",
      errors: 0,
    },
    {
      file: `${S}/orders/resources/order/commands/ship.command.ts`,
      code: "export {};\n",
      errors: 0,
    },
    {
      file: `${S}/orders/workflows/book-carrier.step.ts`,
      code: "export {};\n",
      errors: 0,
    },
    {
      file: `${S}/orders/get-summary.action.ts`,
      code: "export {};\n",
      errors: 1,
    },
    {
      file: `${S}/orders/commands/ship.command.ts`,
      code: "export {};\n",
      errors: 1,
    },
    {
      file: `${S}/orders/resources/order/actions/x.tool.ts`,
      code: "export {};\n",
      errors: 1,
    },
    {
      file: `${S}/orders/webhooks/stripe.webhook.ts`,
      code: "export {};\n",
      errors: 0,
    },
    {
      file: `${S}/orders/stripe.webhook.ts`,
      code: "export {};\n",
      errors: 1,
    },
    { file: "src/lib/send.listener.ts", code: "export {};\n", errors: 1 },
  ],
  "resource-folder": [
    {
      file: `${S}/orders/resources/order-item/order-item.resource.ts`,
      code: `export const orderItem = orders.resource({ name: "orderItem", table });\n`,
      errors: 0,
    },
    {
      file: `${S}/orders/resources/order/order.resource.ts`,
      code: `export const order = orders.resource({ name: "invoice", table });\n`,
      errors: 1,
    },
    {
      file: `${S}/orders/resources/order/order.resource.ts`,
      code: `export const order = defineResource(orders, { name: "invoice", table });\n`,
      errors: 1,
    },
    {
      file: `${S}/orders/resources/order/commands/ship.command.ts`,
      code: `import { order } from "../order.resource";\nexport default order.command("ship", {});\n`,
      errors: 0,
    },
    {
      file: `${S}/orders/resources/order/actions/archive.action.ts`,
      code: `import { invoice } from "../../invoice/invoice.resource";\nexport default invoice.action({ name: "archive" });\n`,
      errors: 1,
    },
    {
      file: `${S}/orders/actions/ship.action.ts`,
      code: `order.command("ship", {});\n`,
      errors: 1,
    },
  ],
  "file-name-matches": [
    {
      file: `${S}/orders/actions/get-summary.action.ts`,
      code: `orders.action({ name: "getSummary" });\n`,
      errors: 0,
    },
    {
      file: `${S}/orders/resources/order/commands/add-item.command.ts`,
      code: `order.command("addItem", {});\n`,
      errors: 0,
    },
    {
      file: `${S}/orders/actions/summary.action.ts`,
      code: `orders.action({ name: "getSummary" });\n`,
      errors: 1,
    },
    // The URL segment's kebab-case: acronyms split, underscores stay.
    {
      file: `${S}/orders/actions/import-csv.action.ts`,
      code: `orders.action({ name: "importCSV" });\n`,
      errors: 0,
    },
    {
      file: `${S}/orders/actions/sync_stock.action.ts`,
      code: `orders.action({ name: "sync_stock" });\n`,
      errors: 0,
    },
  ],
  "service-folder": [
    {
      file: `${S}/orders/orders.service.ts`,
      code: `export const orders = defineService("orders", {});\n`,
      errors: 0,
    },
    {
      file: `${S}/order-billing/order-billing.service.ts`,
      code: `export const s = defineService("orderBilling", {});\n`,
      errors: 0,
    },
    {
      file: `${S}/billing/billing.service.ts`,
      code: `export const a = defineService("orders");\nexport const b = defineService("billing");\n`,
      errors: 2,
    },
  ],
  "colocate-in-service": [
    {
      file: `${S}/orders/actions/get-summary.action.ts`,
      code: `import { orders } from "../orders.service";\norders.action({ name: "getSummary" });\n`,
      errors: 0,
    },
    {
      file: `${S}/orders/actions/charge.action.ts`,
      code: `import { billing } from "../../billing/billing.service";\nbilling.action({ name: "charge" });\n`,
      errors: 1,
    },
  ],
  "no-server-in-client": [
    {
      file: "web/main.ts",
      code: `import { createBrickClient } from "@brickkit/core/client";\nimport type { AppContract } from "../_brick/contract";\nimport React from "react";\nimport { x } from "./x";\n`,
      errors: 0,
    },
    {
      file: "web/bad.ts",
      code: `import { brick } from "@brickkit/effect";\nimport { orders } from "../src/services/orders/orders.service";\nimport "../_brick/services.gen";\n`,
      errors: 3,
    },
  ],
  "no-global-context": [
    {
      file: `${S}/orders/context.ts`,
      code: `let ctx;\nexport function setOrdersContext(c) { ctx = c; }\n`,
      errors: 1,
    },
    {
      file: `${S}/orders/count.ts`,
      code: `let n = 0;\nn = 1;\nconst m = new Map();\n`,
      errors: 0,
    },
  ],
  "no-env-outside-secrets": [
    {
      file: "src/secrets.ts",
      code: `export const x = process.env.X;\n`,
      errors: 0,
    },
    {
      file: "brick.config.ts",
      code: `export default { dev: { port: Number(process.env.P) } };\n`,
      errors: 0,
    },
    {
      file: "src/db.ts",
      code: `const a = process.env.DB;\nconst b = Bun.env.DB;\n`,
      errors: 2,
    },
    {
      file: "src/plugins/audit/audit.plugin.ts",
      code: `export const key = process.env.AUDIT_KEY;\n`,
      errors: 1,
    },
    {
      file: "src/db.test.ts",
      code: `const a = process.env.DB;\n`,
      errors: 0,
    },
  ],
  "action-schemas": [
    {
      file: "src/a.ts",
      code: `s.action({ name: "a", input: x, output: y });\no.command("ship", { input: x, output: y });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `s.action({ name: "a", input: x });\no.command("ship", { decide });\ndefineTool({ name: "t", output: y });\n`,
      errors: 3,
    },
  ],
  "declared-errors": [
    {
      file: "src/a.ts",
      code: `s.action({ name: "a", errors: { NOT_PAID: {} }, execute: ({ error }) => { if (x) return error.NOT_PAID(); return error.NOT_FOUND(); } });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `s.action({ name: "a", execute: ({ error }) => error.NOT_PAID() });\n`,
      errors: 1,
    },
    {
      file: "src/c.ts",
      code: `s.webhook({ name: "a", errors: { NOT_PAID: {} }, execute: ({ error }) => { if (x) return error.NOT_PAID(); return error.NOT_FOUND(); } });\n`,
      errors: 0,
    },
    {
      file: "src/d.ts",
      code: `s.webhook({ name: "a", execute: ({ error }) => error.NOT_PAID() });\n`,
      errors: 1,
    },
  ],
  "return-error": [
    {
      file: "src/a.ts",
      code: `s.action({ name: "a", execute: ({ error }) => { if (x) return error.NOT_FOUND(); throw error.CONFLICT(); } });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `s.action({ name: "a", execute: ({ error }) => {\n  if (x) error.NOT_FOUND();\n} });\n`,
      errors: 1,
      output: `s.action({ name: "a", execute: ({ error }) => {\n  if (x) return error.NOT_FOUND();\n} });\n`,
    },
  ],
  "path-params-in-input": [
    {
      file: "src/a.ts",
      code: `s.action({ name: "a", path: "/:id/summary", input: Schema.Struct({ id: Schema.String }) });\no.action({ name: "b", path: "/:id/x", record: true, input: Schema.Struct({}) });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `s.action({ name: "a", path: "/:id/:slug", input: Schema.Struct({ id: Schema.String }) });\n`,
      errors: 1,
    },
  ],
  "get-is-read-only": [
    {
      file: "src/a.ts",
      code: `s.action({ name: "a", method: "GET", execute: ({ ctx }) => { cache.delete(k); return ctx.db.select().from(x); } });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `s.action({ name: "a", method: "GET", execute: async ({ ctx }) => { await ctx.db.insert(x).values({}); await emitEvent(ctx, "a.b", {}); } });\n`,
      errors: 2,
    },
  ],
  "idempotent-listener": [
    {
      file: "src/a.ts",
      code: `defineListener({ name: "a", run: ({ deliveryId, ctx }) => ctx.db.insert(t).values({ id: deliveryId }) });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `defineListener({ name: "b", run: ({ ctx }) => ctx.db.insert(t).values({}) });\n`,
      errors: 1,
    },
  ],
  "socket-schemas": [
    {
      file: "src/a.ts",
      code: `s.socket({ name: "live", input: { typing: Schema.Struct({ doc: Schema.String }) }, output: {} });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `s.socket({ name: "live", input: { $join: Schema.Struct({}), at: t.String({ format: "date-time" }) }, output: { $left: Schema.Struct({}) } });\n`,
      errors: 3,
    },
  ],
  "no-floating-calls": [
    {
      file: "src/a.ts",
      code: `const billing = useService(b, { from: "orders" });\nconst f = () => Effect.gen(function* () { yield* billing.charge({}); yield* emitEvent(ctx, "a.b", {}); });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `import { emitEvent, useService } from "@brickkit/effect";\nconst billing = useService(b);\nconst f = () => Effect.gen(function* () {\n  billing.charge({});\n  emitEvent(ctx, "a.b", {});\n});\n`,
      errors: 2,
      output: `import { emitEvent, useService } from "@brickkit/effect";\nconst billing = useService(b);\nconst f = () => Effect.gen(function* () {\n  yield* billing.charge({});\n  yield* emitEvent(ctx, "a.b", {});\n});\n`,
    },
    {
      // Outside a generator there is nothing to yield* from, so it is reported without a fix.
      file: "src/c.ts",
      code: `const billing = useService(b);\nasync function f() {\n  billing.charge({});\n}\n`,
      errors: 1,
    },
  ],
  "explicit-access": [
    {
      file: "src/a.ts",
      code: `s.action({ name: "a", authorize: () => true });\ns.action({ name: "b", access: "public" });\nr.use(crud({ access: "public" }));\nr.action({ name: "c", record: true, access: "public" });\nr.command("d", { access: { scope } });\ns.webhook({ name: "w", verify, input: Schema.Struct({}) });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `r.use(crud({ fields: {} }));\nr.use(crud({ access: "public" }));\nr.action({ name: "c", record: true, authorize: () => true });\nr.command("d", { authorize: () => true });\n`,
      errors: 3,
    },
    {
      // An Effect action has no access option: without authorize it is public.
      file: "src/c.ts",
      code: `s.action({ name: "a" });\n`,
      errors: 0,
    },
  ],
  "public-rate-limit": [
    {
      file: "src/a.ts",
      code: `s.action({ name: "a", authorize: () => true });\ns.action({ name: "b", rateLimit: { per: "ip", max: 5, windowMs: 60_000 } });\nr.action({ name: "c", record: true, access: { scope } });\nr.command("d", { access: "public", rateLimit: [{ per: "ip", max: 5, windowMs: 60_000 }] });\ns.tool({ name: "e", authorize: () => true });\ns.action({ name: "f", dashboard: true });\ns.webhook({ name: "w", verify, input: Schema.Struct({}) });\ns.action({ name: "g", ...secured });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `s.action({ name: "a" });\ns.action({ name: "b", access: "public" });\nr.command("d", { access: "public" });\ns.tool({ name: "e" });\ns.action({ name: "f", rateLimit: [] });\ns.action({ name: "g", dashboard: false });\n`,
      errors: 6,
    },
  ],
  "socket-authorize": [
    {
      file: "src/a.ts",
      code: `s.socket({ name: "a", authorize: () => true, join: () => true });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `s.socket({ name: "a", authorize: () => true });\ns.socket({ name: "b", public: true });\n`,
      errors: 2,
    },
  ],
  "no-wildcard-origins": [
    {
      file: "src/a.ts",
      code: `const o = { allowedOrigins: ["https://a.dev"] };\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `const o = { allowedOrigins: ["*"], trustedOrigins: "*" };\n`,
      errors: 2,
    },
  ],
  "description-required": [
    {
      file: "src/a.ts",
      code: `s.action({ name: "a", description: "A" });\ndefineService("o", { events: { placed: Schema.Struct({}).annotate({ description: "Placed" }) } });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `s.socket({ name: "a" });\ndefineService("o", { events: { placed: Schema.Struct({}) } });\n`,
      errors: 2,
    },
    {
      file: "src/c.ts",
      code: `s.webhook({ name: "a", description: "A", verify, input });\ns.webhook({ name: "b", verify, input });\n`,
      errors: 1,
    },
  ],
  naming: [
    {
      file: "src/a.ts",
      code: `s.action({ name: "getUser" });\no.command("ship", {});\nawait emitEvent(ctx, "order.shipped", {});\nlive.emit(\`doc:\${id}\`, "updated", {});\ndefineService("o", { events: { itemAdded: x, sent: y } });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `s.action({ name: "user_get" });\nawait emitEvent(ctx, "ship-order", {});\nlive.emit("everyone", "updated", {});\ndefineService("o", { events: { place: x } });\n`,
      errors: 4,
    },
  ],
  "no-console": [
    {
      file: "src/a.ts",
      code: `console.log("boot");\ns.action({ name: "a", execute: ({ ctx }) => ctx.logger.info("x") });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `s.action({ name: "a", execute: () => console.log("x") });\n`,
      errors: 1,
    },
  ],
  "plugin-manifest": [
    {
      file: "src/a.ts",
      code: `definePlugin({ name: "@acme/brick-comments", brick: ">=0.10.0", options: Schema.Struct({ maxLength: Schema.Number.annotate({ description: "Longest comment" }) }), app: ({ on }) => { let client; on("start", async () => { client = new RedisClient(); await client.connect(); }); } });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `definePlugin({ name: "comments", app: async () => {} });\n`,
      errors: 4,
    },
    {
      file: "src/c.ts",
      code: `definePlugin({ name: "@acme/brick-cache", brick: ">=0.10.0", options: Schema.Struct({ ttl: Schema.Number }), tables: async () => ({}), app: () => { const client = createClient(); } });\n`,
      errors: 3,
    },
  ],
};

describe("lint file rules", () => {
  it("has valid and invalid cases for every rule", () => {
    expect(Object.keys(CASES).sort()).toEqual(Object.keys(rules).sort());
  });

  for (const [rule, cases] of Object.entries(CASES))
    it(rule, () => {
      const result = lintCases(rule, cases);
      for (const c of cases) {
        expect({ file: c.file, errors: result.count(c.file) }).toEqual({
          file: c.file,
          errors: c.errors,
        });
        if (c.output !== undefined)
          expect(result.output(c.file)).toBe(c.output);
      }
      for (const message of result.messages) {
        expect(message.rule).toBe(`brick/${rule}`);
      }
    });

  it("points no-global-context at deps", () => {
    const result = lintCases("no-global-context", [
      {
        file: `${S}/orders/context.ts`,
        code: `export let carrier;\nexport function setCarrier(c) { carrier = c; }\n`,
        errors: 1,
      },
    ]);
    expect(result.messages[0]?.message).toContain("ctx.deps");
    expect(result.messages[0]?.message).toContain("useDeps()");
  });

  it("maps every define* export of @brickkit/effect, or ignores it on purpose", () => {
    // Not definitions the rules check: values, catalogs, patches and low-level plugin builders.
    const ignored = [
      "defineDatabase",
      "defineEvents",
      "definePatch",
      "defineSecret",
      "defineServicePlugin",
      "defineStorage",
      "defineResourcePlugin",
    ];
    for (const name of Object.keys(effect).filter((key) =>
      key.startsWith("define"),
    ))
      expect([
        name,
        name in DEFINE_FUNCTIONS || ignored.includes(name),
      ]).toEqual([name, true]);
  });
});
