import { afterEach, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

const cli = resolve(import.meta.dir, "../src/bin.ts");
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

const S = "src/services";
// The app's tables come from the drizzle-orm that @brickkit/core resolves.
const SQLITE = resolve(
  import.meta.dir,
  "../../core/node_modules/drizzle-orm/sqlite-core",
);
/** The app entry; each action file it imports registers itself with its service. */
const app = (...actions: string[]) => `import { brick } from "@brickkit/core";
${actions.map((action) => `import "./services/${action}";\n`).join("")}import { orders } from "./services/orders/orders.service";
import { billing } from "./services/billing/billing.service";

export default brick({ services: [orders, billing], requestLogging: false });
`;
const SUMMARY = `${S}/orders/actions/get-summary.action.ts`;
const COPY = `${S}/orders/actions/get-summary-copy.action.ts`;
/** A second action whose name shares the URL segment of getSummary. */
const copySource = `import { Effect } from "effect";
import { orders } from "../orders.service";

export default orders.action({
  name: "get-summary",
  execute: () => Effect.succeed(null),
});
`;
const DUPLICATES = [
  "orders/actions/get-summary.action",
  "orders/actions/get-summary-copy.action",
];
const BASE: Record<string, string> = {
  "src/app.ts": app(),
  [`${S}/orders/orders.service.ts`]: `import { defineDatabase, defineService } from "@brickkit/core";
import { ordersTable } from "./tables/orders.table";

export const orders = defineService("orders", {
  database: defineDatabase({ sqlite: ":memory:", tables: { ordersTable } }),
});
`,
  [`${S}/orders/tables/orders.table.ts`]: `import { sqliteTable, text } from "${SQLITE}";

export const ordersTable = sqliteTable("orders", { id: text("id").primaryKey() });
`,
  [`${S}/orders/schema.ts`]: `export { ordersTable } from "./tables/orders.table";\n`,
  [SUMMARY]: `import { Effect, Schema } from "effect";
import { orders } from "../orders.service";

export default orders.action({
  name: "getSummary",
  input: Schema.Struct({}),
  output: Schema.Struct({ count: Schema.Number }),
  guard: () => Effect.void,
  execute: () => Effect.succeed({ count: 0 }),
});
`,
  [`${S}/orders/actions/get-summary.test.ts`]: "export {};\n",
  [`${S}/billing/billing.service.ts`]: `import { defineService } from "@brickkit/core";

export const billing = defineService("billing");
`,
};

async function project(files: Record<string, string>) {
  const root = await mkdtemp(resolve(import.meta.dir, "../.brick-lint-test-"));
  roots.push(root);
  for (const [file, source] of Object.entries(files))
    await Bun.write(join(root, file), source);
  return root;
}

async function lint(root: string) {
  const child = Bun.spawn([process.execPath, cli, "lint"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

it("passes a project laid out by the rules", async () => {
  const root = await project({
    ...BASE,
    "brick.config.ts": `export default { lint: { presets: ["recommended", "layout"], rules: { "brick/test-colocated": "error" } } };\n`,
  });
  const result = await lint(root);
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain("No lint problems");
  expect(result.code).toBe(0);
});

it("reports file and app rules with file:line, and fails on errors", async () => {
  const root = await project({
    ...BASE,
    "brick.config.ts": `export default { lint: { presets: ["recommended", "layout"], rules: { "brick/test-colocated": "warn" } } };\n`,
    [`${S}/billing/actions/charge.action.ts`]: `import { Effect, Schema } from "effect";
import { billing } from "../billing.service";
import { ordersTable } from "../../orders/tables/orders.table";

export default billing.action({
  name: "charge",
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  execute: () => Effect.succeed({ table: String(ordersTable) }),
});
`,
    // An action with neither `guard` nor middleware is public, so only a command needs `access`.
    [`${S}/billing/resources/invoice/commands/refund.command.ts`]: `import { Effect, Schema } from "effect";
import { invoice } from "../invoice.resource";

export default invoice.command("refund", {
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  guard: () => Effect.void,
});
`,
    [`${S}/billing/resources/invoice/commands/refund.test.ts`]: "export {};\n",
    [`${S}/billing/lib/report.ts`]: `import { ordersTable } from "../../orders/schema";\n\nexport const source = ordersTable;\n`,
    "src/extra.ts": `import { brick } from "@brickkit/core";\n\nexport const second = brick({});\n`,
  });
  const result = await lint(root);
  expect(result.stderr).toBe("");
  const lines = result.stdout.split("\n");
  const has = (file: string, rule: string, severity = "error") =>
    expect(
      lines.some(
        (line) =>
          line.startsWith(file) &&
          line.includes(`  ${severity}  `) &&
          line.endsWith(rule),
      ),
    ).toBe(true);
  has(
    `${S}/billing/actions/charge.action.ts:3:1`,
    "brick/no-cross-service-tables",
  );
  has(
    `${S}/billing/resources/invoice/commands/refund.command.ts:4:`,
    "brick/explicit-access",
  );
  // An action in a service with no middleware that does not say `public: true`.
  has(`${S}/billing/actions/charge.action.ts:6:`, "brick/explicit-access");
  has(
    `${S}/billing/actions/charge.action.ts:6:`,
    "brick/public-rate-limit",
    "warning",
  );
  has(
    `${S}/billing/actions/charge.action.ts:1:1`,
    "brick/test-colocated",
    "warning",
  );
  has(`${S}/billing/lib/report.ts:1:1`, "brick/no-cross-service-tables");
  has("src/extra.ts:3:", "brick/single-app-entry");
  expect(result.stdout).toContain("✖ 7 problems (5 errors, 2 warnings)");
  expect(result.code).toBe(1);
});

it("refuses to turn off no-cross-service-tables", async () => {
  const root = await project({
    ...BASE,
    "brick.config.ts": `export default { lint: { rules: { "brick/no-cross-service-tables": "off" } } };\n`,
  });
  const result = await lint(root);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("always an error and cannot be turned off");
});

it("declared-events checks emitted names against the service's catalog", async () => {
  const root = await project({
    ...BASE,
    "brick.config.ts": `export default { lint: { presets: [], rules: { "brick/declared-events": "error" } } };\n`,
    [`${S}/billing/billing.service.ts`]: `import { defineDatabase, defineService } from "@brickkit/core";
import { Schema } from "effect";
import { sqliteTable, text } from "${SQLITE}";

const invoices = sqliteTable("invoices", { id: text("id").primaryKey() });
export const billing = defineService("billing", {
  database: defineDatabase({ sqlite: ":memory:", tables: { invoices } }),
  events: { charged: Schema.Struct({ id: Schema.String }) },
});
billing.resource({ name: "invoice", table: invoices, id: invoices.id });
`,
    [`${S}/billing/listeners/emit.ts`]: `import { emitEvent } from "@brickkit/core";

export const ok = () => emitEvent("billing.charged", { id: "1" });
export const bad = () => emitEvent("billing.refunded", {});
export const crud = () => emitEvent("invoice.create", {});
export const notCrud = () => emitEvent("invoice.archive", {});
`,
  });
  const result = await lint(root);
  expect(result.stderr).toBe("");
  const problems = result.stdout
    .split("\n")
    .filter((line) => line.endsWith("brick/declared-events"));
  expect(problems).toHaveLength(2);
  expect(problems[0]).toStartWith(`${S}/billing/listeners/emit.ts:4:`);
  expect(problems[0]).toContain(`"billing.refunded"`);
  expect(problems[1]).toStartWith(`${S}/billing/listeners/emit.ts:6:`);
  expect(problems[1]).toContain(`"invoice.archive"`);
});

it("unique-names reports two declarations that share a URL segment", async () => {
  const root = await project({
    ...BASE,
    "brick.config.ts": `export default { lint: { presets: [], rules: { "brick/unique-names": "error" } } };\n`,
    [COPY]: copySource,
    "src/app.ts": app(...DUPLICATES),
  });
  const result = await lint(root);
  expect(result.code).toBe(1);
  expect(result.stdout).toMatch(/src\/app\.ts:1:1 {2}error .*"get-summary"/);
  expect(result.stdout).toContain("brick/unique-names");
});

it("fails an app with duplicate names even when unique-names is off", async () => {
  const root = await project({
    ...BASE,
    "brick.config.ts": `export default { lint: { presets: [] } };\n`,
    [COPY]: copySource,
    "src/app.ts": app(...DUPLICATES),
  });
  const result = await lint(root);
  expect(result.code).toBe(1);
  expect(result.stdout).toMatch(/src\/app\.ts:1:1 {2}error .*"get-summary"/);
});

it("fails an app with duplicate names when unique-names is only a warning", async () => {
  const root = await project({
    ...BASE,
    "brick.config.ts": `export default { lint: { presets: [], rules: { "brick/unique-names": "warn" } } };\n`,
    [COPY]: copySource,
    "src/app.ts": app(...DUPLICATES),
  });
  const result = await lint(root);
  expect(result.code).toBe(1);
  expect(result.stdout).toMatch(/src\/app\.ts:1:1 {2}error .*"get-summary"/);
});

it("scans .cts sources", async () => {
  const root = await project({
    ...BASE,
    "brick.config.ts": `export default { lint: { presets: [] } };\n`,
    [`${S}/billing/lib/schema.cts`]: `export { ordersTable as orders } from "../../orders/schema";\n`,
  });
  const result = await lint(root);
  expect(result.stdout).toContain(`${S}/billing/lib/schema.cts:1:1`);
});

it("no-cross-service-tables sees tables re-exported from another service", async () => {
  const root = await project({
    ...BASE,
    "brick.config.ts": `export default { lint: { presets: [] } };\n`,
    [`${S}/billing/lib/tables.ts`]: `export { ordersTable } from "../../orders/tables/orders.table";\n`,
    [`${S}/billing/lib/schema.ts`]: `export { ordersTable as orders } from "../../orders/schema";\n`,
  });
  const result = await lint(root);
  expect(result.stdout).toContain(
    `${S}/billing/lib/tables.ts:1:1  error  Service "billing" imports orders.table.ts from orders/`,
  );
  expect(result.stdout).toContain(
    `${S}/billing/lib/schema.ts:1:1  error  Service "billing" imports table "ordersTable" owned by "orders"`,
  );
  expect(result.code).toBe(1);
});

it("test-colocated accepts any test file name beside the action", async () => {
  const { [`${S}/orders/actions/get-summary.test.ts`]: _, ...base } = BASE;
  const root = await project({
    ...base,
    "brick.config.ts": `export default { lint: { presets: [], rules: { "brick/test-colocated": "error" } } };\n`,
    [`${S}/orders/actions/get-summary.spec.mts`]: "export {};\n",
  });
  const result = await lint(root);
  expect(result.stdout).toContain("✔ No lint problems");
  expect(result.code).toBe(0);
});

it("says it skipped the app rules when there is no config and no src/app.ts", async () => {
  const { "src/app.ts": _, ...withoutEntry } = BASE;
  const result = await lint(await project(withoutEntry));
  expect(result.stderr.trim()).toBe(
    "Brick: src/app.ts not found, so the app rules were skipped; pass the entry: brick lint <entry>.",
  );
  expect(result.code).toBe(0);
});
