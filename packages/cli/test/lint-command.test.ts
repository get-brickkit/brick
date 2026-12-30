import { expect, it, setDefaultTimeout } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runCli, tempDir } from "./helpers";

setDefaultTimeout(60_000); // The tests start processes.

const S = "src/services";
// The app's tables come from the drizzle-orm that @brickkit/core resolves.
const SQLITE = resolve(
  import.meta.dir,
  "../../core/node_modules/drizzle-orm/sqlite-core",
);
/** The app entry; each action file it imports registers itself with its service. */
const app = (...actions: string[]) => `import * as Brick from "@brickkit/core";
${actions.map((action) => `import "./services/${action}";\n`).join("")}import { orders } from "./services/orders/orders.service";
import { billing } from "./services/billing/billing.service";

export default Brick.App({ services: [orders, billing], requestLogging: false });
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
  [`${S}/orders/orders.service.ts`]: `import * as Brick from "@brickkit/core";
import { ordersTable } from "./tables/orders.table";

export const orders = Brick.Service("orders", {
  database: Brick.Database("orders", { sqlite: ":memory:", tables: { ordersTable } }),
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
  [`${S}/billing/billing.service.ts`]: `import * as Brick from "@brickkit/core";

export const billing = Brick.Service("billing");
`,
};

async function project(files: Record<string, string>) {
  const root = tempDir(".brick-lint-test", resolve(import.meta.dir, ".."));
  // .gitignore names the folder, and oxlint skips what git ignores: a repo of its own ends that.
  await mkdir(join(root, ".git"));
  for (const [file, source] of Object.entries(files))
    await Bun.write(join(root, file), source);
  return root;
}

const lint = (root: string) => runCli(["lint"], { cwd: root });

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
    "src/extra.ts": `import * as Brick from "@brickkit/core";\n\nexport const second = Brick.App({});\n`,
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

it("runs no app rule on a test file or in a test folder", async () => {
  const table = "../../src/services/orders/tables/orders.table";
  const importing = (path: string) =>
    `import { ordersTable } from "${path}";\n\nexport const seed = ordersTable;\n`;
  const root = await project({
    ...BASE,
    "brick.config.ts": `export default { lint: { presets: ["recommended", "layout"] } };\n`,
    "test/helpers.ts": `import * as Brick from "@brickkit/core";\n\nexport const make = () => Brick.App({});\n`,
    "tests/setup.ts": `import * as Brick from "@brickkit/core";\n\nexport const make = () => Brick.App({});\n`,
    "src/app.test.ts": `import * as Brick from "@brickkit/core";\n\nexport const make = () => Brick.App({});\n`,
    "test/seed/orders.ts": importing(table),
    [`${S}/billing/test/seed.ts`]: importing(
      "../../orders/tables/orders.table",
    ),
    [`${S}/billing/__tests__/seed.ts`]: importing(
      "../../orders/tables/orders.table",
    ),
  });
  const result = await lint(root);
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain("✔ No lint problems");
  expect(result.code).toBe(0);
});

it("checks a service whose own folder is named like a test folder", async () => {
  const importing = (path: string) =>
    `import { ordersTable } from "${path}";\n\nexport const source = ordersTable;\n`;
  const root = await project({
    ...BASE,
    "brick.config.ts": `export default { lint: { presets: [] } };\n`,
    "src/app.ts": `import * as Brick from "@brickkit/core";
import { orders } from "./services/orders/orders.service";

const tests = Brick.Service("tests");
export default Brick.App({ services: [orders, tests], requestLogging: false });
`,
    [`${S}/tests/lib/report.ts`]: importing("../../orders/schema"),
    [`${S}/tests/test/seed.ts`]: importing("../../orders/schema"),
    [`${S}/tests/lib/report.test.ts`]: importing("../../orders/schema"),
  });
  const result = await lint(root);
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain(
    `${S}/tests/lib/report.ts:1:1  error  Service "tests" imports the table "ordersTable", which "orders" owns.`,
  );
  expect(result.stdout).toContain("✖ 1 problem ");
});

it("names no owner for a table in a folder that is not a service", async () => {
  const root = await project({
    ...BASE,
    "brick.config.ts": `export default { lint: { presets: [] } };\n`,
    [`${S}/shared/tables/tags.table.ts`]: `import { sqliteTable, text } from "${SQLITE}";\n\nexport const tags = sqliteTable("tags", { id: text("id").primaryKey() });\n`,
    [`${S}/billing/lib/tags.ts`]: `export { tags } from "../../shared/tables/tags.table";\n`,
  });
  const result = await lint(root);
  expect(result.stdout).toContain(
    `${S}/billing/lib/tags.ts:1:1  error  Service "billing" imports tags.table.ts from shared/, which is not a service of this app. Move the table into the service that owns it, and call an action of that service from the others.  brick/no-cross-service-tables`,
  );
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
    [`${S}/billing/billing.service.ts`]: `import * as Brick from "@brickkit/core";
import { Effect, Schema } from "effect";
import { sqliteTable, text } from "${SQLITE}";

const invoices = sqliteTable("invoices", { id: text("id").primaryKey() });
export const billing = Brick.Service("billing", {
  database: Brick.Database("billing", { sqlite: ":memory:", tables: { invoices } }),
  events: { charged: Schema.Struct({ id: Schema.String }) },
});
billing.resource({ name: "invoice", table: invoices, id: invoices.id });
billing.action({
  name: "charge",
  emits: ["billing.charged", "billing.refunded"],
  execute: () => Effect.void,
});
`,
    [`${S}/billing/listeners/emit.ts`]: `import * as Brick from "@brickkit/core";

export const ok = () => Brick.emitEvent("billing.charged", { id: "1" });
export const bad = () => Brick.emitEvent("billing.refunded", {});
export const crud = () => Brick.emitEvent("invoice.create", {});
export const notCrud = () => Brick.emitEvent("invoice.archive", {});
`,
  });
  const result = await lint(root);
  expect(result.stderr).toBe("");
  const problems = result.stdout
    .split("\n")
    .filter((line) => line.endsWith("brick/declared-events"));
  expect(problems).toHaveLength(3);
  // What the action's `emits` names.
  expect(problems[0]).toContain(`"billing.refunded", which is not in`);
  expect(problems[1]).toStartWith(`${S}/billing/listeners/emit.ts:4:`);
  expect(problems[1]).toContain(`"billing.refunded"`);
  expect(problems[2]).toStartWith(`${S}/billing/listeners/emit.ts:6:`);
  expect(problems[2]).toContain(`"invoice.archive"`);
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
    `${S}/billing/lib/tables.ts:1:1  error  Service "billing" imports orders.table.ts, which "orders" owns. Call an action of "orders" instead (yield* someAction.run(input, ctx)), or listen to its events. If no action gives what you need, add one to "orders".`,
  );
  expect(result.stdout).toContain(
    `${S}/billing/lib/schema.ts:1:1  error  Service "billing" imports the table "ordersTable", which "orders" owns. Call an action of "orders" instead`,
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

/** An app whose mailer reads a Config that no service lists, and a script that reads one too. */
const MAIL_APP = {
  ...BASE,
  "src/app.ts": `import * as Brick from "@brickkit/core";
import { Mailer } from "@/mailer";
import * as settings from "./settings";
import { billing } from "./services/billing/billing.service";

export default Brick.App({ services: [billing], layer: Mailer.layer, requestLogging: Boolean(settings.region) });
`,
  "tsconfig.json": `{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }\n`,
  "src/settings.ts": `import { Config } from "effect";

export const mailKey = Config.Redacted("LINT_MAIL_KEY");
export const region = Config.String("LINT_REGION");
`,
  "src/mailer.ts": `import { Context, Effect, Layer, Redacted } from "effect";
import { mailKey, region } from "./settings";

export class Mailer extends Context.Service<Mailer, { readonly key: string }>()("Mailer") {
  static readonly layer: Layer.Layer<Mailer, unknown> = Layer.effect(Mailer)(
    Effect.gen(function* () {
      yield* Effect.log(yield* region);
      return { key: Redacted.value(yield* mailKey) };
    }),
  );
}
`,
  "scripts/seed.ts": `import { Config, Effect } from "effect";

await Effect.runPromise(Effect.gen(function* () { yield* Config.String("LINT_MAIL_KEY"); yield* Config.String("LINT_SEED"); }));
`,
  [`${S}/billing/billing.service.ts`]: `import * as Brick from "@brickkit/core";
import { region } from "../../settings";

const shared = { region };
export const billing = Brick.Service("billing", { config: { ...shared } });
`,
};

it("reports a Config the app needs and Brick is not given, where it is declared", async () => {
  const found = await lint(await project(MAIL_APP));
  expect(found.stderr).toBe("");
  expect(found.stdout).toBe(
    "src/settings.ts:3:1  warning  The app reads LINT_MAIL_KEY, but its check at startup does not know of it. List this Config in `Brick.App({ config })`, or in the `config` of the service or plugin that reads it.  brick/declared-config\n\n✖ 1 problem (0 errors, 1 warning)\n",
  );
  expect(found.code).toBe(0);

  for (const [file, before, after] of [
    [
      "src/app.ts",
      "layer: Mailer.layer",
      "layer: Mailer.layer, config: { key: settings.mailKey }",
    ],
    [`${S}/billing/billing.service.ts`, "{ region }", "{ region, mailKey }"],
  ] as const) {
    const source = (MAIL_APP as Record<string, string>)[file]!;
    const fixed = await lint(
      await project({ ...MAIL_APP, [file]: source.replaceAll(before, after) }),
    );
    expect(fixed.stdout).toContain("No lint problems");
  }
}, 30000);

it("reports the same Config from a folder inside the project", async () => {
  const root = await project({
    "brick.config.ts": "export default {};\n",
    ...MAIL_APP,
  });
  const found = await lint(join(root, "src"));
  expect(found.stdout).toContain("The app reads LINT_MAIL_KEY");
});

// The bundler would keep one side of each, and make a layer for some environments look like one for all.
it.each(["NODE_ENV", "BUN_ENV"])(
  "does not report a Config of a layer that %s picks",
  async (name) => {
    const picked = await lint(
      await project({
        ...MAIL_APP,
        "src/app.ts": MAIL_APP["src/app.ts"]
          .replace(
            "layer: Mailer.layer",
            `layer: process.env.${name} !== "production" ? Mailer.layer : Layer.empty as never`,
          )
          .replace("import", `import { Layer } from "effect";\nimport`),
      }),
    );
    expect(picked.stdout).toContain("No lint problems");
  },
);

it("reports what the host cannot run, at the definition", async () => {
  const root = await project({
    ...BASE,
    "brick.config.ts": `export default { host: "vercel" };\n`,
    "src/app.ts": app("orders/actions/get-summary.action"),
    [`${S}/orders/orders.service.ts`]: `import * as Brick from "@brickkit/core";
import { Effect } from "effect";
import { schedule, scheduleTable } from "@brickkit/schedules";

export const orders = Brick.Service("orders", {
  database: Brick.Database("orders", {
    sqlite: "./orders.db",
    tables: { schedules: scheduleTable("sqlite") },
  }),
});

export const tag = { name: "cleanup" };
schedule(orders, {
  name: "cleanup",
  every: "1h",
  run: () => Effect.void,
});
`,
    [`${S}/orders/tables/orders.table.ts`]: "export {};\n",
    [`${S}/orders/schema.ts`]: "export {};\n",
  });
  const found = await lint(root);
  expect(found.code).toBe(1);
  expect(found.stdout).toContain(
    `${S}/orders/orders.service.ts:6:1  error  Brick: the database 'orders' is a SQLite file`,
  );
  expect(found.stdout).toContain(
    `${S}/orders/orders.service.ts:13:1  error  Brick: the schedule 'orders.cleanup' would never run on Vercel`,
  );
});

it("finds a finding in its own service's files first", async () => {
  const service = (name: string, define: string) =>
    `import * as Brick from "@brickkit/core";
import { socket } from "@brickkit/sockets";

export const ${name} = Brick.Service("${name}");

${define}
`;
  const found = await lint(
    await project({
      "brick.config.ts": `export default { host: "vercel" };\n`,
      "src/app.ts": `import * as Brick from "@brickkit/core";
import { billing } from "./services/billing/billing.service";
import { orders } from "./services/orders/orders.service";

export default Brick.App({ services: [billing, orders] });
`,
      // The other service matches the more telling pattern.
      [`${S}/billing/billing.service.ts`]: service(
        "billing",
        `socket(billing, { name: "live", path: "/live", public: true, client: {}, server: {} });`,
      ),
      [`${S}/orders/orders.service.ts`]: service(
        "orders",
        `const live = {
  path: "/live",
  name: "live",
  public: true as const,
  client: {},
  server: {},
};
socket(orders, live);`,
      ),
    }),
  );
  expect(found.stdout).toContain(
    `${S}/orders/orders.service.ts:8:1  warning  Brick: the socket 'orders.live'`,
  );
});
