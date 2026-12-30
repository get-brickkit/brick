import { describe, expect, it } from "bun:test";
import { rules } from "../../src/lint/presets";
import { lintCases, type Case } from "./helpers";

const S = "src/services";
const action = (name: string, extra = "") =>
  `import { orders } from "../orders.service";\nexport default orders.action({ name: "${name}", input: Schema.Struct({}), output: Schema.Struct({})${extra}, execute: () => Effect.succeed({}) });\n`;

const IMPORT = `import * as Brick from "@brickkit/core";\n`;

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
      code: `export const orders = Brick.Service("orders", {});\n`,
      errors: 0,
    },
    {
      file: `${S}/orders/resources/order/order.resource.ts`,
      code: `export const order = orders.resource({ name: "order", table });\nexport const items = sqliteTable("items", {});\n`,
      errors: 0,
    },
    {
      file: "src/app.ts",
      code: `const s = Brick.Service("orders");\norders.tool({ name: "find" });\n`,
      errors: 2,
    },
    {
      file: `${S}/orders/orders.events.ts`,
      code: `export const t = pgTable("outbox", {});\n`,
      errors: 1,
    },
    {
      file: `${S}/orders/webhooks/stripe.webhook.ts`,
      code: `import { webhook } from "@brickkit/webhooks";\nwebhook(orders, { name: "stripe", verify, input: Schema.Struct({}), execute: () => Effect.succeed({}) });\n`,
      errors: 0,
    },
    {
      file: "src/hooks.ts",
      code: `import { webhook } from "@brickkit/webhooks";\nwebhook(orders, { name: "stripe", verify, input: Schema.Struct({}), execute: () => Effect.succeed({}) });\n`,
      errors: 1,
    },
    {
      file: `${S}/orders/listeners/notify.listener.ts`,
      code: `orders.listener({ name: "notify", on: "x", run: () => Effect.void });\n`,
      errors: 0,
    },
    {
      file: `${S}/orders/schedules/prune.schedule.ts`,
      code: `import { schedule } from "@brickkit/schedules";\nschedule(orders, { name: "prune", every: "1h", run: () => Effect.void });\n`,
      errors: 0,
    },
    {
      file: "src/parts.ts",
      code: `import { schedule } from "@brickkit/schedules";\norders.listener({ name: "notify", on: "x", run: () => Effect.void });\nschedule(orders, { name: "prune", every: "1h", run() {} });\n`,
      errors: 2,
    },
    {
      // Another library's calls: neither has a `run`.
      file: "src/queue.ts",
      code: `queue.schedule({ name: "job", at: now });\nserver.listener({ port: 1 });\n`,
      errors: 0,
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
    // A table file takes its name from the exported identifier or the SQL name,
    // with `_` read as `-`.
    {
      file: `${S}/orders/tables/event-types.table.ts`,
      code: `export const eventTypes = sqliteTable("event_types", {});\n`,
      errors: 0,
    },
    {
      file: `${S}/orders/tables/event-type.table.ts`,
      code: `export const eventTypeRows = sqliteTable("event_type", {});\n`,
      errors: 0,
    },
    {
      file: `${S}/orders/tables/line-items.table.ts`,
      code: `export const lineItems = sqliteTable("lineItems", {});\n`,
      errors: 0,
    },
    {
      // The identifier names the file; the SQL name is free.
      file: `${S}/billing/tables/event-types.table.ts`,
      code: `export const eventTypes = pgTable("billing_event_type", {});\n`,
      errors: 0,
    },
    {
      // The SQL name names the file; the identifier is free.
      file: `${S}/orders/tables/orders.table.ts`,
      code: `export const ordersTable = sqliteTable("orders", {});\n`,
      errors: 0,
    },
    {
      // Files that keep the SQL name's underscore still pass.
      file: `${S}/orders/tables/event_types.table.ts`,
      code: `export const rows = sqliteTable("event_types", {});\n`,
      errors: 0,
    },
    {
      // Plural against singular is a different name: the rule does not inflect.
      file: `${S}/shipping/tables/event-type.table.ts`,
      code: `export const eventTypes = sqliteTable("event_types", {});\n`,
      errors: 1,
    },
    {
      file: `${S}/shipping/tables/types.table.ts`,
      code: `export const eventTypes = sqliteTable("event_types", {});\n`,
      errors: 1,
    },
    {
      file: `${S}/orders/listeners/send-receipt.listener.ts`,
      code: `orders.listener({ name: "sendReceipt", on: "x", run: () => Effect.void });\n`,
      errors: 0,
    },
    {
      file: `${S}/orders/listeners/receipt.listener.ts`,
      code: `orders.listener({ name: "sendReceipt", on: "x", run: () => Effect.void });\n`,
      errors: 1,
    },
    {
      file: `${S}/orders/schedules/nightly.schedule.ts`,
      code: `import { schedule } from "@brickkit/schedules";\nschedule(orders, { name: "prune", every: "1h", run: () => Effect.void });\n`,
      errors: 1,
    },
  ],
  "service-folder": [
    {
      file: `${S}/orders/orders.service.ts`,
      code: `export const orders = Brick.Service("orders", {});\n`,
      errors: 0,
    },
    {
      file: `${S}/order-billing/order-billing.service.ts`,
      code: `export const s = Brick.Service("orderBilling", {});\n`,
      errors: 0,
    },
    {
      file: `${S}/billing/billing.service.ts`,
      code: `export const a = Brick.Service("orders");\nexport const b = Brick.Service("billing");\n`,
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
    {
      // The event may be another service's; the listener belongs to its own.
      file: `${S}/orders/listeners/notify.listener.ts`,
      code: `import { billing } from "../../billing/billing.service";\nimport { orders } from "../orders.service";\norders.listener({ name: "notify", on: billing.events.paid, run: () => Effect.void });\n`,
      errors: 0,
    },
    {
      file: `${S}/orders/listeners/charge.listener.ts`,
      code: `import { billing } from "../../billing/billing.service";\nbilling.listener({ name: "charge", on: "x", run: () => Effect.void });\n`,
      errors: 1,
    },
    {
      file: `${S}/orders/schedules/charge.schedule.ts`,
      code: `import { schedule } from "@brickkit/schedules";\nimport { billing } from "../../billing/billing.service";\nschedule(billing, { name: "charge", every: "1h", run: () => Effect.void });\n`,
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
      code: `import * as Brick from "@brickkit/core";\nimport { orders } from "../src/services/orders/orders.service";\nimport "../_brick/services.gen";\n`,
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
      code: `s.action({ name: "a", input: x });\no.command("ship", { decide });\ns.tool({ name: "t", output: y });\n`,
      errors: 3,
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
      code: `s.action({ name: "a", method: "GET", execute: async ({ ctx }) => { await ctx.db.insert(x).values({}); await Brick.emitEvent("a.b", {}); } });\n`,
      errors: 2,
    },
  ],
  "idempotent-listener": [
    {
      file: "src/a.ts",
      code: `s.listener({ name: "a", run: ({ deliveryId, ctx }) => ctx.db.insert(t).values({ id: deliveryId }) });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `s.listener({ name: "b", run: ({ ctx }) => ctx.db.insert(t).values({}) });\n`,
      errors: 1,
    },
  ],
  "socket-schemas": [
    {
      file: "src/a.ts",
      code: `import { socket } from "@brickkit/sockets";\nsocket(s, { name: "live", input: { typing: Schema.Struct({ doc: Schema.String }) }, output: {} });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `import { socket } from "@brickkit/sockets";\nsocket(s, { name: "live", input: { $join: Schema.Struct({}) }, output: { $left: Schema.Struct({}) } });\n`,
      errors: 2,
    },
  ],
  "no-floating-calls": [
    {
      file: "src/a.ts",
      code: `const billing = useService(b, { from: "orders" });\nconst f = () => Effect.gen(function* () { yield* billing.charge({}); yield* Brick.emitEvent("a.b", {}); });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `import * as Brick from "@brickkit/core";\nconst billing = Brick.useService(b);\nconst f = () => Effect.gen(function* () {\n  billing.charge({});\n  Brick.emitEvent("a.b", {});\n});\n`,
      errors: 2,
      output: `import * as Brick from "@brickkit/core";\nconst billing = Brick.useService(b);\nconst f = () => Effect.gen(function* () {\n  yield* billing.charge({});\n  yield* Brick.emitEvent("a.b", {});\n});\n`,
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
      code: `import { webhook } from "@brickkit/webhooks";\ns.action({ name: "a", guard: () => Effect.void });\ns.action({ name: "b", public: true });\nr.use(Brick.crud({ access: "public" }));\nr.action({ name: "c", record: true, access: "public" });\nr.command("d", { access: { scope } });\nwebhook(s, { name: "w", verify, input: Schema.Struct({}) });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `r.use(Brick.crud({ fields: {} }));\nr.use(Brick.crud({ access: "public" }));\nr.action({ name: "c", record: true, guard: () => Effect.void });\nr.command("d", { guard: () => Effect.void });\n`,
      errors: 3,
    },
    {
      // A plain action loads no row, so it needs no access option.
      file: "src/c.ts",
      code: `s.action({ name: "a" });\n`,
      errors: 0,
    },
    {
      // No middleware on the service, no guard and no `public: true`: public by omission.
      file: "src/d.ts",
      code: `const s = Brick.Service("s", {});\ns.action({ name: "a" });\ns.action({ name: "b", dashboard: false });\ns.action({ name: "c", public: false });\n`,
      errors: 3,
    },
    {
      // Said out loud, or protected: nothing to report.
      file: "src/e.ts",
      code: `const s = Brick.Service("s", {});\ns.action({ name: "a", public: true });\ns.action({ name: "b", guard: () => Effect.void });\ns.action({ name: "c", dashboard: true });\ns.action({ name: "d", record: true, access: { scope } });\n`,
      errors: 0,
    },
    {
      // The service's middleware protects its actions; `public: true` still opts one out.
      file: "src/f.ts",
      code: `const s = Brick.Service("s", { middleware: [Authenticated] });\ns.action({ name: "a" });\ns.action({ name: "b", public: true });\n`,
      errors: 0,
    },
    {
      // A service this file cannot see is not flagged, as in public-rate-limit.
      file: "src/g.ts",
      code: `import { s } from "./elsewhere";\ns.action({ name: "a" });\n`,
      errors: 0,
    },
    {
      // A record action without access is one report, not two.
      file: "src/h.ts",
      code: `const s = Brick.Service("s", {});\ns.action({ name: "a", record: true });\n`,
      errors: 1,
    },
    {
      // A comment or a string is not middleware.
      file: "src/i.ts",
      code: `const s = Brick.Service("s", {\n  // middleware: [AdminKey],\n  description: "middleware: [AdminKey]",\n});\ns.action({ name: "a" });\n`,
      errors: 1,
    },
    {
      // Neither is an empty list or `undefined`.
      file: "src/j.ts",
      code: `const a = Brick.Service("a", { middleware: [] });\na.action({ name: "x" });\nconst b = Brick.Service("b", { middleware: undefined });\nb.action({ name: "y" });\nconst c = Brick.Service("c", { middleware: [ /* none */ ] });\nc.action({ name: "z" });\n`,
      errors: 3,
    },
    {
      // A config the file cannot read, or one with a spread, may hold middleware: not reported.
      file: "src/k.ts",
      code: `const a = Brick.Service("a", cfg);\na.action({ name: "x" });\nconst b = Brick.Service("b", { ...withAuth });\nb.action({ name: "y" });\nconst c = Brick.Service("c", withAuth({}));\nc.action({ name: "z" });\n`,
      errors: 0,
    },
    {
      // A quoted key and a middleware that holds something count; a `)` in a string does not end the call.
      file: "src/l.ts",
      code: `const a = Brick.Service("a", { "middleware": [Auth] });\na.action({ name: "x" });\nconst b = Brick.Service("b)", { description: ")", middleware: [Auth] });\nb.action({ name: "y" });\n`,
      errors: 0,
    },
    {
      // The same, read through an import.
      file: "src/svc.ts",
      code: `export const s = Brick.Service("s", {\n  // middleware: [AdminKey],\n});\n`,
      errors: 0,
    },
    {
      file: "src/m.ts",
      code: `import { s } from "./svc";\ns.action({ name: "a" });\n`,
      errors: 1,
    },
  ],
  "public-rate-limit": [
    {
      file: "src/a.ts",
      code: `import { webhook } from "@brickkit/webhooks";\ns.action({ name: "a", guard: () => Effect.void });\ns.action({ name: "b", rateLimit: { per: "ip", max: 5, windowMs: 60_000 } });\nr.action({ name: "c", record: true, access: { scope } });\nr.command("d", { access: "public", rateLimit: [{ per: "ip", max: 5, windowMs: 60_000 }] });\ns.tool({ name: "e", guard: () => Effect.void });\ns.action({ name: "f", dashboard: true });\nwebhook(s, { name: "w", verify, input: Schema.Struct({}) });\ns.action({ name: "g", ...secured });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `const s = Brick.Service("s", {});\ns.action({ name: "a" });\ns.action({ name: "b", public: true });\nr.command("d", { public: true });\ns.tool({ name: "e" });\ns.action({ name: "f", rateLimit: [] });\ns.action({ name: "g", dashboard: false });\n`,
      errors: 6,
    },
    {
      // A service with middleware protects its actions; `public: true` opts one out.
      file: "src/c.ts",
      code: `const s = Brick.Service("s", { middleware: [Authenticated] });\ns.action({ name: "a" });\ns.tool({ name: "b" });\ns.action({ name: "c", public: true });\n`,
      errors: 1,
    },
    {
      // A service this file cannot see is not flagged.
      file: "src/d.ts",
      code: `import { s } from "./elsewhere";\ns.action({ name: "a" });\n`,
      errors: 0,
    },
    {
      // An empty list is no middleware; a config the file cannot read is not flagged.
      file: "src/e.ts",
      code: `const a = Brick.Service("a", { middleware: [] });\na.action({ name: "x" });\nconst b = Brick.Service("b", cfg);\nb.action({ name: "y" });\n`,
      errors: 1,
    },
  ],
  "socket-guard": [
    {
      file: "src/a.ts",
      code: `import { socket } from "@brickkit/sockets";\nsocket(s, { name: "a", guard: () => Effect.void, join: () => true });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `import { socket } from "@brickkit/sockets";\nsocket(s, { name: "a", guard: () => Effect.void });\nsocket(s, { name: "b", public: true });\n`,
      errors: 2,
    },
    {
      // The service's middleware authenticates the socket, as it does for public-rate-limit.
      file: "src/c.ts",
      code: `import { socket } from "@brickkit/sockets";\nconst s = Brick.Service("s", { middleware: [Authenticated] });\nsocket(s, { name: "a", join: () => true });\n`,
      errors: 0,
    },
    {
      // Middleware does not cover `join`, and `public: true` skips the middleware.
      file: "src/d.ts",
      code: `import { socket } from "@brickkit/sockets";\nconst s = Brick.Service("s", { middleware: [Authenticated] });\nsocket(s, { name: "a" });\nsocket(s, { name: "b", public: true, join: () => true });\n`,
      errors: 2,
    },
    {
      // No middleware, or a service this file cannot see: the socket needs its own guard.
      file: "src/e.ts",
      code: `import { socket } from "@brickkit/sockets";\nconst s = Brick.Service("s", {});\nsocket(s, { name: "a", join: () => true });\n`,
      errors: 1,
    },
    {
      file: "src/f.ts",
      code: `import { socket } from "@brickkit/sockets";\nimport { s } from "./elsewhere";\nsocket(s, { name: "a", join: () => true });\n`,
      errors: 1,
    },
    {
      // A comment, a string, an empty list or `undefined` is no middleware: the socket is open.
      file: "src/g.ts",
      code: `import { socket } from "@brickkit/sockets";\nconst a = Brick.Service("a", {\n  // middleware: [AdminKey],\n});\nsocket(a, { name: "x", join: () => true });\nconst b = Brick.Service("b", { middleware: [] });\nsocket(b, { name: "y", join: () => true });\nconst c = Brick.Service("c", { middleware: undefined, description: "middleware: [A]" });\nsocket(c, { name: "z", join: () => true });\n`,
      errors: 3,
    },
    {
      // A config the file cannot read may hold middleware, but the rule does not trust it: guard the socket.
      file: "src/h.ts",
      code: `import { socket } from "@brickkit/sockets";\nconst a = Brick.Service("a", cfg);\nsocket(a, { name: "x", join: () => true });\nconst b = Brick.Service("b", { ...withAuth, middleware: [Auth] });\nsocket(b, { name: "y", join: () => true });\n`,
      errors: 2,
    },
    {
      // Only an absent `public` or a literal `false` leaves the middleware in force.
      file: "src/i.ts",
      code: `import { socket } from "@brickkit/sockets";\nconst s = Brick.Service("s", { middleware: [Auth] });\nsocket(s, { name: "a", join: () => true, public: false });\nsocket(s, { name: "b", join: () => true });\nsocket(s, { name: "c", join: () => true, public: isOpen });\nsocket(s, { name: "d", join: () => true, public: true as const });\nsocket(s, { name: "e", join: () => true, public: !0 });\nsocket(s, { name: "f", join: () => true, ...open });\n`,
      errors: 4,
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
      code: `s.action({ name: "a", description: "A" });\nBrick.Service("o", { events: { placed: Schema.Struct({}).annotate({ description: "Placed" }) } });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `import { socket } from "@brickkit/sockets";\nsocket(s, { name: "a" });\nBrick.Service("o", { events: { placed: Schema.Struct({}) } });\n`,
      errors: 2,
    },
    {
      file: "src/c.ts",
      code: `import { webhook } from "@brickkit/webhooks";\nwebhook(s, { name: "a", description: "A", verify, input });\nwebhook(s, { name: "b", verify, input });\n`,
      errors: 1,
    },
  ],
  naming: [
    {
      file: "src/a.ts",
      code: `s.action({ name: "getUser" });\no.command("ship", {});\nawait Brick.emitEvent("order.shipped", {});\nlive.emit(\`doc:\${id}\`, "updated", {});\nBrick.Service("o", { events: { itemAdded: x, sent: y } });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `s.action({ name: "user_get" });\nawait Brick.emitEvent("ship-order", {});\nlive.emit("everyone", "updated", {});\nBrick.Service("o", { events: { place: x } });\n`,
      errors: 4,
    },
  ],
  "no-console": [
    {
      file: "src/a.ts",
      code: `console.log("boot");\ns.action({ name: "a", execute: ({ ctx }) => Effect.log("x") });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `s.action({ name: "a", execute: () => console.log("x") });\n`,
      errors: 1,
    },
    {
      file: "src/c.ts",
      code: `s.listener({ name: "a", on: "x", run: () => console.log("x") });\n`,
      errors: 1,
    },
  ],
  "plugin-manifest": [
    {
      file: "src/a.ts",
      code: `Brick.Plugin({ name: "@acme/brick-comments", brick: ">=0.10.0", options: Schema.Struct({ maxLength: Schema.Number.annotate({ description: "Longest comment" }) }), app: ({ on }) => { let client; on("start", async () => { client = new RedisClient(); await client.connect(); }); } });\n`,
      errors: 0,
    },
    {
      file: "src/b.ts",
      code: `Brick.Plugin({ name: "comments", app: async () => {} });\n`,
      errors: 4,
    },
    {
      file: "src/c.ts",
      code: `Brick.Plugin({ name: "@acme/brick-cache", brick: ">=0.10.0", options: Schema.Struct({ ttl: Schema.Number }), tables: async () => ({}), app: () => { const client = createClient(); } });\n`,
      errors: 3,
    },
  ],
};

describe("lint file rules", () => {
  it("lets browser code import the text or the address of an asset, and of nothing else", () => {
    const service = `${S}/orders/orders.service.ts`;
    const allowed = [
      "CHANGELOG.md",
      "docs/guide.mdx",
      "NOTES.txt",
      "brand/logo.SVG",
      "brand/font.woff2",
    ];
    const refused = [
      service,
      ".env",
      ".git/config",
      ".aws/notes.txt",
      "docs/.private/notes.md",
      "prod.env",
      "ops/env.production",
      "config/service-account.json",
      "server.pem",
      "server.pem.bak",
      "id_ed25519",
      "secrets.ts.bak",
      "app.js.map",
      "page.astro",
      "App.vue",
      "dump.sql",
      "users.csv",
      "mail.html",
      // Vite finds this one for "hidden.md".
      "hidden.md.ts",
    ];
    const links = {
      "linked.md": "CHANGELOG.md",
      "env.txt": ".env",
      "code.txt": service,
      "loop.txt": "loop.txt",
      "nowhere.txt": "missing.txt",
    };
    const imports: Record<string, number> = {
      "../CHANGELOG.md?url&no-inline": 0,
      "../linked.md?raw": 0,
      "../CHANGELOG.md": 1,
      "../CHANGELOG.md?rawish": 1,
      "../config/service-account.json?raw&/../../CHANGELOG.md?": 1,
      "../CHANGELOG.md?/../.env?raw": 1,
      "../hidden.md?raw": 1,
      "../docs?raw": 1,
      "../env.txt?raw": 1,
      "../code.txt?raw": 1,
      "../loop.txt?raw": 1,
      "../nowhere.txt?raw": 1,
    };
    for (const query of ["raw", "url"]) {
      for (const file of allowed) imports[`../${file}?${query}`] = 0;
      for (const file of refused) imports[`../${file}?${query}`] = 1;
    }
    const cases = Object.keys(imports).map((source, index) => ({
      file: `web/import-${index}.ts`,
      code: `import text from "${source}";\n`,
    }));
    const result = lintCases(
      "no-server-in-client",
      [
        ...cases,
        ...[...allowed, ...refused].map((file) => ({ file, code: "" })),
      ],
      { links },
    );
    expect(
      Object.fromEntries(
        Object.keys(imports).map((source, index) => [
          source,
          result.count(cases[index]!.file),
        ]),
      ),
    ).toEqual(imports);
    const at = Object.keys(imports).indexOf("../prod.env?raw");
    expect(
      result.messages.find((m) => m.file === cases[at]!.file)?.message,
    ).toContain("With ?raw or ?url it also imports Markdown, .txt, CSS");
  });

  it("checks a service whose folder is named like a test folder, not a folder of test helpers", () => {
    const code = `export const x = process.env.X;\n`;
    const files = {
      // The service.
      [`${S}/tests/lib/report.ts`]: 1,
      [`${S}/tests/actions/run.action.ts`]: 1,
      // Its own tests.
      [`${S}/tests/lib/report.test.ts`]: 0,
      [`${S}/tests/__tests__/seed.ts`]: 0,
      // Helpers, beside a service that only tests use.
      [`${S}/__tests__/seed.ts`]: 0,
      [`${S}/test/seed.ts`]: 0,
      [`${S}/orders/tests/seed.ts`]: 0,
    };
    const result = lintCases(
      "no-env-outside-secrets",
      [
        ...Object.keys(files).map((file) => ({ file, code })),
        {
          file: `${S}/tests/tests.service.ts`,
          code: `${IMPORT}export const tests = Brick.Service("tests");\n`,
        },
        {
          file: `${S}/__tests__/fake.service.ts`,
          code: `${IMPORT}export const fake = Brick.Service("fake");\n`,
        },
        {
          file: `${S}/test/test.service.ts`,
          code: `${IMPORT}// Brick.Service("test")\nexport const app = Brick.App({});\n`,
        },
      ],
      {
        // What Emacs makes for a file with unsaved changes.
        links: { [`${S}/tests/.#tests.service.ts`]: "user@host.1234" },
      },
    );
    expect(
      Object.fromEntries(
        Object.keys(files).map((file) => [file, result.count(file)]),
      ),
    ).toEqual(files);
  });

  it("has valid and invalid cases for every rule", () => {
    expect(Object.keys(CASES).sort()).toEqual(Object.keys(rules).sort());
  });

  for (const [rule, cases] of Object.entries(CASES))
    it(rule, () => {
      const result = lintCases(
        rule,
        cases.map((c) =>
          c.code.includes("Brick.") && !c.code.includes("* as Brick")
            ? { ...c, code: IMPORT + c.code }
            : c,
        ),
      );
      for (const c of cases) {
        expect({ file: c.file, errors: result.count(c.file) }).toEqual({
          file: c.file,
          errors: c.errors,
        });
        if (c.output !== undefined)
          expect(result.output(c.file)).toEndWith(c.output);
      }
      for (const message of result.messages) {
        expect(message.rule).toBe(`brick/${rule}`);
      }
    });

  it("accepts common verbs, and says how to add one it does not know", () => {
    const names =
      "analyzeCalls askAboutCall connectCalendar deactivate disconnect rateMessage reactivate reorderStates shareReport sortStates frobnicateCall".split(
        " ",
      );
    const cases = names.map((name) => ({
      file: `src/${name}.ts`,
      code: `s.action({ name: "${name}" });\n`,
      errors: 0,
    }));
    expect(lintCases("naming", cases).messages).toMatchObject([
      {
        file: "src/frobnicateCall.ts",
        message: `action "frobnicateCall" starts with "frobnicate", which is not in Brick's list of verbs. Start with one, such as getUser or archive, or add the word to lint.verbs in brick.config.ts.`,
      },
    ]);
    const extended = lintCases("naming", cases, { verbs: ["frobnicate"] });
    expect(extended.messages).toEqual([]);
  });

  it("asks no output of an action whose every result is a Response", () => {
    const results = {
      // An Effect of one.
      "() => Effect.succeed(new Response(stream))": 0,
      "() => Effect.succeed(Response.json({}))": 0,
      "() => Effect.sync(() => new Response())": 0,
      "() => Effect.map(load, (body) => new Response(body))": 0,
      "() => load.pipe(Effect.map((body) => new Response(body)))": 0,
      "() => load.pipe(Effect.flatMap((x) => Effect.succeed(new Response(x))))": 0,
      "() => Effect.gen(function* () { yield* load; return new Response(); })": 0,
      "() => { const body = make(); return Effect.succeed(new Response(body)); }": 0,
      "() => Effect.succeed(ok ? new Response() : Response.error())": 0,
      "() => { if (x) return Effect.fail(e); return Effect.succeed(new Response()); }": 0,
      // A generator, which may refuse the call.
      "function* () { return new Response(new ReadableStream({ start() { return 1; } })); }": 0,
      "function* () { if (!x) return yield* new Brick.NotFound({}); return new Response(); }": 0,
      "function* () { if (!x) return yield* Effect.fail(e); return new Response(); }": 0,
      "function* () { const r = new Response(); r.headers.set('a', 'b'); return r; }": 0,
      // What the source types, the compiler checks.
      "function* () { const r: Response = yield* proxy(); return r; }": 0,
      "(): Effect.Effect<Response, Error> => proxy()": 0,
      "() => Effect.promise(async () => new Response())": 0,
      // The way out that the hint names, for what the rule does not read.
      "function* () { const r: Response = yield* load.pipe(Effect.map(() => new Response()), Effect.withSpan('a')); return r; }": 0,
      "function* () { const r: Response = yield* Effect.gen(function* () { if (x) { return new Response('a'); } else { return new Response('b'); } }); return r; }": 0,
      "function* () { const r: Response = yield* Effect.promise(() => fetch(url)); return r; }": 0,
      "() => load.pipe(Effect.map(() => new Response()), Effect.withSpan('a'))": 1,
      "function* () { if (x) { return new Response('a'); } else { return new Response('b'); } }": 1,
      "() => Effect.promise(() => fetch(url))": 1,
      "() => Effect.tryPromise(async () => new Response())": 1,
      // A promise of one, which only Effect.promise waits for.
      "() => Effect.sync(async () => new Response())": 1,
      "() => Effect.map(load, async () => new Response())": 1,
      "() => load.pipe(Effect.andThen(async () => Effect.succeed(new Response())))": 1,
      "async () => Effect.succeed(new Response())": 1,
      // A result that is not one, or may not be.
      "() => Effect.succeed({ response: new Response() })": 1,
      "() => proxy()": 1,
      "() => new Response()": 1,
      "(): Effect.Effect<{ a: Response }> => proxy()": 1,
      "() => Effect.succeed(ok ? new Response() : { ok })": 1,
      "function* () { if (x) return { x }; return new Response(); }": 1,
      "function* () { if (x) return; return new Response(); }": 1,
      "function* () { if (x) return Effect.fail(e); return new Response(); }": 1,
      "function* () { if (x) return new Response(); }": 1,
      "function* () { return yield* new Brick.NotFound({}); }": 1,
      "function* () { const r = yield* proxy(); return r; }": 1,
      "function* () { let r: Response; r = yield* proxy(); return r; }": 0,
      "function* () { let r = new Response(); r = {}; return r; }": 1,
      "function* () { const { r } = { r: new Response() }; return r; }": 1,
      "function* () { const r = new Response(); return yield* Effect.map(a, (r) => r); }": 1,
      "function* () { const f = () => { return new Response(); }; return f; }": 1,
      "function* () { { const r = new Response(); } return r; }": 1,
      "function* () { const f = () => { const r = new Response(); }; return r; }": 1,
      "function* () { const r = new Response(); try { a(); } catch (r) { return r; } return r; }": 1,
      "() => make().pipe(Effect.map(() => new Response()), Effect.orElseSucceed(() => 1))": 1,
      handler: 1,
    };
    const config = (execute: string, name = "a") =>
      `{ name: "${name}", input: x, execute: ${execute} }`;
    const cases = Object.keys(results).map((execute, index) => ({
      file: `src/a${index}.ts`,
      code: `s.action(${config(execute)});\n`,
    }));
    const made = config("() => Effect.succeed(new Response())");
    const result = lintCases("action-schemas", [
      ...cases,
      { file: "src/tool.ts", code: `s.tool(${made});\n` },
      {
        file: "src/no-input.ts",
        code: `s.action(${made.replace("input: x, ", "")});\n`,
      },
      {
        file: "src/imported.ts",
        code: `import { Response } from "./model";\ns.action(${made});\n`,
      },
      {
        file: "src/declared.ts",
        code: `export class Response {}\ns.action(${made});\n`,
      },
    ]);
    expect(
      Object.fromEntries(
        Object.keys(results).map((execute, index) => [
          execute,
          result.count(cases[index]!.file),
        ]),
      ),
    ).toEqual(results);
    for (const file of ["tool", "imported", "declared", "no-input"])
      expect([file, result.count(`src/${file}.ts`)]).toEqual([file, 1]);
    const said = (file: string) =>
      result.messages.find((m) => m.file === file)?.message;
    expect(said("src/no-input.ts")).toBe('action "a" declares no input.');
    // The hint is for an action that has a Response somewhere, and no other.
    const at = (execute: string) =>
      said(cases[Object.keys(results).indexOf(execute)]!.file);
    expect(at("function* () { if (x) return new Response(); }")).toContain(
      'ends with "const r: Response = yield* ...; return r;"',
    );
    expect(at("() => Effect.promise(() => fetch(url))")).toContain(
      "const r: Response",
    );
    expect(at("() => proxy()")).toBe('action "a" declares no output.');
  });

  it("points no-global-context at Layers", () => {
    const result = lintCases("no-global-context", [
      {
        file: `${S}/orders/context.ts`,
        code: `export let carrier;\nexport function setCarrier(c) { carrier = c; }\n`,
      },
    ]);
    expect(result.messages[0]?.message).toContain("Layer");
    expect(result.messages[0]?.message).toContain("yield*");
  });

  it("knows a definition by the import it comes through, whatever the file calls it", () => {
    const file = (name: string) => `${S}/${name}/${name}.service.ts`;
    const result = lintCases("service-folder", [
      {
        file: file("space"),
        code: `import * as B from "@brickkit/core";\nexport const s = B.Service("space");\n`,
      },
      {
        file: file("named"),
        code: `import { Service as Make } from "@brickkit/core";\nexport const s = Make("named");\n`,
      },
      {
        file: file("effect"),
        code: `import { Context } from "effect";\nexport const s = Context.Service("effect");\n`,
      },
      {
        file: file("other"),
        code: `import * as Brick from "./mine";\nimport { Service } from "@acme/kit";\nexport const a = Brick.Service("other");\nexport const b = Service("other");\n`,
      },
    ]);
    expect(
      ["space", "named", "effect", "other"].map((name) =>
        result.count(file(name)),
      ),
    ).toEqual([0, 0, 1, 1]);
  });
});
