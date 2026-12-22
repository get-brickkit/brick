import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codemod, filesOf } from "./codemod-brick-names";

/** Runs the codemod on files by path, checks that a second run changes nothing, and returns the files and what was left. */
function run(files: Record<string, string>) {
  const sources = Object.entries(files).map(([path, text]) => ({
    path: `/app/${path}`,
    text,
  }));
  const { changed, left } = codemod(sources);
  const after = sources.map(({ path, text }) => ({
    path,
    text: changed.get(path) ?? text,
  }));
  expect([...codemod(after).changed.keys()]).toEqual([]);
  return {
    files: Object.fromEntries(
      after.map(({ path, text }) => [path.slice("/app/".length), text]),
    ),
    left: left.map(
      ({ path, line, reason }) =>
        `${path.slice("/app/".length)}:${line} ${reason}`,
    ),
  };
}
const one = (text: string) => {
  const { files, left } = run({ "app.ts": text });
  return { text: files["app.ts"]!, left };
};

test("renames calls, types and values, and reads all of them from one import", () => {
  const { text, left } =
    one(`import { brick, crud, defineService, type BrickApp } from "@brickkit/core";
import { memory, defineStorage as storageOf } from "@brickkit/core";
import { Effect } from "effect";

const orders = defineService("orders", { storage: storageOf({ driver: memory() }) });
crud(orders, { name: "order" });
export const app: BrickApp<never> = brick({ services: [orders] });
`);
  expect(left).toEqual([]);
  expect(text).toBe(`import * as Brick from "@brickkit/core";
import { Effect } from "effect";

const orders = Brick.Service("orders", { storage: Brick.Storage({ driver: Brick.memory() }) });
Brick.crud(orders, { name: "order" });
export const app: Brick.App<never> = Brick.App({ services: [orders] });
`);
});

test("keeps a file's own namespace, quotes, shorthand keys and type-only imports", () => {
  const { files, left } = run({
    "space.ts": `import * as B from '@brickkit/core';\nimport { memory } from '@brickkit/core';\nexport const a = B.defineService('a', { x: { memory } });\ntype O = B.BrickOptions;\n`,
    "types.ts": `import type { AnyService, BrickApp } from "@brickkit/core";\nexport type Both = AnyService | BrickApp;\nexport type T = import("@brickkit/core").BrickOptions;\n`,
  });
  expect(left).toEqual([]);
  expect(files).toEqual({
    "space.ts": `import * as B from '@brickkit/core';\nexport const a = B.Service('a', { x: { memory: B.memory } });\ntype O = B.AppOptions;\n`,
    "types.ts": `import type * as Brick from "@brickkit/core";\nexport type Both = Brick.AnyService | Brick.App;\nexport type T = import("@brickkit/core").AppOptions;\n`,
  });
});

test("a local name that shadows an import, and another library's, stay", () => {
  const source = `import { Service, defineService } from "./mine";
import { brick } from "@brickkit/core";
class Service2 extends Service {}
export const a = defineService("a");
export function each(brick: () => void) {
  brick();
}
export default brick({});
`;
  const { text, left } = one(source);
  expect(left).toEqual([]);
  expect(text).toBe(
    source
      .replace("import { brick }", "import * as Brick")
      .replace("default brick({})", "default Brick.App({})"),
  );
});

test("a file where Brick is something else is left whole", () => {
  const source = `import { defineService } from "@brickkit/core";
import { Brick } from "./wall";
export const a = defineService("a", { x: Brick });
`;
  const { text, left } = one(source);
  expect(text).toBe(source);
  expect(left).toEqual([
    "app.ts:1 `Brick` is already the name of something else in this file, so nothing here was changed: rename that one and run this again",
  ]);
});

test("names a database after the service that uses it, across files", () => {
  const { files, left } = run({
    "db.ts": `import { defineDatabase } from "@brickkit/core";
export const named = defineDatabase({ name: "main", sqlite: "a.db", tables: {} });
export const unnamed = defineDatabase({
  sqlite: "b.db",
  tables: {},
});
export const lonely = defineDatabase({ sqlite: "c.db", tables: {} });
export const spread = defineDatabase({ ...options, tables: {} });
`,
    "orders.ts": `import { defineDatabase, defineService } from "@brickkit/core";
import { unnamed } from "./db";
export const orders = defineService("orders", { database: unnamed });
export const billing = defineService("billing", { database: defineDatabase({ sqlite: ":memory:", tables: {} }) });
`,
  });
  expect(files["db.ts"]).toBe(`import * as Brick from "@brickkit/core";
import { defineDatabase } from "@brickkit/core";
export const named = Brick.Database("main", { sqlite: "a.db", tables: {} });
export const unnamed = Brick.Database("orders", {
  sqlite: "b.db",
  tables: {},
});
export const lonely = defineDatabase({ sqlite: "c.db", tables: {} });
export const spread = defineDatabase({ ...options, tables: {} });
`);
  expect(files["orders.ts"]).toContain(
    `Brick.Database("billing", { sqlite: ":memory:", tables: {} })`,
  );
  expect(left).toEqual([
    "db.ts:7 no service with a plain name was found to use this database. Give Brick.Database the name of its folder of migrations, which was the name of the first service that uses it",
    "db.ts:8 the database's name may come from the spread: pass it first",
  ]);
});

test("keeps the comments around what it removes", () => {
  const { text } = one(`import { defineDatabase } from "@brickkit/core";
export const first = defineDatabase({
  name: "first",
  // A URL, so the pool closes.
  postgres: url,
  tables: {},
});
export const last = defineDatabase({
  postgres: url, // from the environment
  // Its folder of migrations.
  name: "last",
});
`);
  expect(text).toContain(`Brick.Database("first", {
  // A URL, so the pool closes.
  postgres: url,
  tables: {},
})`);
  expect(text).toContain("postgres: url, // from the environment");
  expect(text).toContain("// Its folder of migrations.");
  expect(() => new Bun.Transpiler({ loader: "ts" }).scan(text)).not.toThrow();
});

test("leaves code that parses when it removes the only item, or the last", () => {
  for (const config of [
    '{ name: "a", }',
    '{ name: "a" }',
    '{ postgres: url, name: "a", }',
    '{ postgres: url, /* its folder */ name: "a", }',
    '{ postgres: url, /* its folder */ name: "a" /* , */, }',
    '{ postgres: url, /* its folder */ name: "a" }',
  ]) {
    const { text } = one(`import { defineDatabase } from "@brickkit/core";
export const db = defineDatabase(${config});
`);
    expect(text).toContain('Brick.Database("a", {');
    expect(() => new Bun.Transpiler({ loader: "ts" }).scan(text)).not.toThrow();
  }
});

test("uses the Config that a file imports from effect, in whichever import", () => {
  const { text, left } = one(`import { Effect } from "effect";
import { Config } from "effect";
import { defineSecret } from "@brickkit/core";
export const url = defineSecret("DATABASE_URL");
export const none = Effect.void;
`);
  expect(left).toEqual([]);
  expect(text).toContain('Config.Redacted("DATABASE_URL")');
  expect(text.match(/Config\b(?=[^(]*from "effect")/g)).toHaveLength(1);
});

const service = `import { defineService } from "@brickkit/core";
export const orders = defineService("orders", {});
`;
const listener = (kind = "defineListener", rest = `on: "*"`) =>
  `import { ${kind} } from "@brickkit/core";
import { Effect } from "effect";
export const part = ${kind}({ name: "part", ${rest}, run: () => Effect.void });
`;

test("moves a listener and a schedule onto the service of their folder", () => {
  const { files, left } = run({
    "src/services/orders/orders.service.ts": `${service}export const table = 1;\n`,
    "src/services/orders/listeners/part.listener.ts": listener(),
    "src/services/orders/listeners/more.ts": `import { table } from "../orders.service";\n${listener()
      .replaceAll("part", "more")
      .replace("Effect.void", "table")}`,
    "src/services/orders/schedules/other.ts": listener(
      "defineSchedule",
      `every: "1m"`,
    ).replace("const part", "const other"),
    "src/app.ts": `import { brick } from "@brickkit/core";
import "../_brick/services.gen";
import { part } from "./services/orders/listeners/part.listener";
import { orders } from "./services/orders/orders.service";
import { more } from "./services/orders/listeners/more";
import { other } from "./services/orders/schedules/other";
export default brick({
  services: [orders],
  events: { listeners: [part, more], schedules: [other] },
});
`,
  });
  expect(left).toEqual([]);
  expect(files["src/services/orders/listeners/part.listener.ts"])
    .toBe(`import { Effect } from "effect";
import { orders } from "../orders.service";
export const part = orders.listener({ name: "part", on: "*", run: () => Effect.void });
`);
  expect(files["src/services/orders/listeners/more.ts"]).toContain(
    `import { table, orders } from "../orders.service";`,
  );
  // `services.gen` imports a definition file; any other file still has to be run.
  expect(files["src/app.ts"]).toBe(`import * as Brick from "@brickkit/core";
import "../_brick/services.gen";
import { orders } from "./services/orders/orders.service";
import "./services/orders/listeners/more";
import "./services/orders/schedules/other";
export default Brick.App({
  services: [orders],
});
`);
});

test("moves a part written in the app's own list, and keeps dispatch", () => {
  const { text, left } =
    one(`import { brick, defineListener, defineService, emitEvent } from "@brickkit/core";
const orders = defineService("orders");
const second = defineListener({ name: "b", on: "x", run });
export const app = brick({
  services: [orders],
  events: {
    dispatch: { batchSize: 1 },
    listeners: [defineListener({ name: "a", on: "*", run: () => emitEvent("y", 1) }), second],
  },
});
`);
  expect(left).toEqual([]);
  expect(text).toBe(`import * as Brick from "@brickkit/core";
const orders = Brick.Service("orders");
const second = orders.listener({ name: "b", on: "x", run });
orders.listener({ name: "a", on: "*", run: () => Brick.emitEvent("y", 1) });
export const app = Brick.App({
  services: [orders],
  events: {
    dispatch: { batchSize: 1 },
  },
});
`);
});

test("leaves data that only looks like an app's events", () => {
  const source = `import { memory } from "@brickkit/core";
memory();
export const definition = { events: { listeners: [], dispatch: true, schedules: [{ name: "a" }] } };
`;
  const { text, left } = one(source);
  expect(left).toEqual([]);
  expect(text).toContain(
    'events: { listeners: [], dispatch: true, schedules: [{ name: "a" }] }',
  );
});

test("leaves a listener whose service is not certain, and says why", () => {
  const app = (
    services: string,
    more = "",
  ) => `import { brick } from "@brickkit/core";
import { a, b } from "./services";
import { part } from "./part";
${more}export default brick({ services: [${services}], events: { listeners: [part] } });
`;
  const services = `import { defineService } from "@brickkit/core";
export const a = defineService("a");
export const b = defineService("b");
`;
  const uncertain = run({
    "app.ts": app("a, b"),
    "part.ts": listener(),
    "services.ts": services,
  });
  expect(uncertain.files["part.ts"]).toBe(listener());
  expect(uncertain.files["app.ts"]).toContain("listeners: [part]");
  expect(uncertain.left).toEqual([
    "part.ts:3 defineListener: which service it belongs to is not certain. declare it on its service: service.listener({ ... })",
  ]);
  const elsewhere = run({
    "app.ts": app("a", "export const worker = brick({ services: [a] });\n"),
    "part.ts": listener(),
    "services.ts": services,
  });
  expect(elsewhere.left[0]).toContain(
    "another app serves its service without it (/app/app.ts)",
  );
  const cycle = run({
    "app.ts": app("a"),
    "part.ts": listener(),
    "services.ts": `import { part } from "./part";\nvoid part;\n${services}`,
  });
  expect(cycle.left[0]).toContain("imports this one, so a would not exist yet");
  const early =
    one(`import { brick, defineListener, defineService } from "@brickkit/core";
const part = defineListener({ name: "a", on: "x", run });
const orders = defineService("orders");
brick({ services: [orders], events: { listeners: [part] } });
`);
  expect(early.left[0]).toContain("it is declared before its service, orders");
});

test("turns simple secrets into Config, where an option takes one", () => {
  const { files, left } = run({
    "secrets.ts": `import { defineSecret } from "@brickkit/core";
export const databaseUrl = defineSecret("DATABASE_URL").url();
export const port = defineSecret("PORT").default("3333").transform(Number);
export const site = defineSecret("SITE").url().default("http://localhost");
export const key = defineSecret("KEY");
export const checked = defineSecret("CHECKED").validate((v) => v.length > 3);
export const early = defineSecret("EARLY").require();
`,
    "app.ts": `import { defineDatabase, defineSecret, defineService, hmacSignature } from "@brickkit/core";
import { databaseUrl, key } from "./secrets";
const db = defineDatabase({ name: "main", postgres: databaseUrl.require(), tables: {} });
const file = defineDatabase({ name: "file", sqlite: defineSecret("FILE").default("app.db").require(), tables: {} });
export const verify = hmacSignature({ header: "x", secret: [key, defineSecret("OLD")] });
export const send = () => key.require();
`,
  });
  expect(files["secrets.ts"])
    .toBe(`import { defineSecret } from "@brickkit/core";
import { Config } from "effect";
export const databaseUrl = Config.Redacted("DATABASE_URL");
export const port = Config.Finite("PORT").pipe(Config.withDefault(3333));
export const site = Config.URL("SITE").pipe(Config.withDefault(new URL("http://localhost")));
export const key = Config.Redacted("KEY");
export const checked = defineSecret("CHECKED").validate((v) => v.length > 3);
export const early = defineSecret("EARLY").require();
`);
  expect(files["app.ts"]).toBe(`import * as Brick from "@brickkit/core";
import { databaseUrl, key } from "./secrets";
import { Config } from "effect";
const db = Brick.Database("main", { postgres: databaseUrl, tables: {} });
const file = Brick.Database("file", { sqlite: Config.String("FILE").pipe(Config.withDefault("app.db")), tables: {} });
export const verify = Brick.hmacSignature({ header: "x", secret: [key, Config.Redacted("OLD")] });
export const send = () => key.require();
`);
  expect(left).toEqual([
    "app.ts:6 key is a Config now, and has no .require: list it in the service's `config` and read ctx.config, or yield* it in a layer",
    "secrets.ts:2 converted, but Brick takes the URL as text, so .url() no longer checks it when the app starts",
    "secrets.ts:4 converted, but the value is now a URL and no longer a string: use its .href where text is needed",
    "secrets.ts:6 defineSecret: .validate(...) has no direct form: write the check with Config.schema, or a conversion with Config.map",
    "secrets.ts:7 defineSecret: .require() reads the value here, and a Config has none yet: list the Config in a service's `config` and read ctx.config, or yield* it in a layer",
  ]);
});

test("says what it leaves: removed functions, exports, secrets options and import()", () => {
  const { left } =
    one(`import { brick, defineAction, defineEvents, definePlugin, resetSecrets } from "@brickkit/core";
export { defineService } from "@brickkit/core";
const get = defineAction({ name: "get" });
const events = defineEvents("a", {});
resetSecrets();
definePlugin({ name: "p", secrets: {} });
brick({ secrets: {} });
await import("@brickkit/core");
`);
  expect(left).toEqual([
    "app.ts:2 re-exports defineService, which is now Service",
    "app.ts:3 defineAction: declare it on its service: service.action({ ... })",
    "app.ts:4 defineEvents: declare the events on their service, `events: { ... }`, and read service.events",
    "app.ts:5 resetSecrets: is gone: tests set values with a ConfigProvider layer, and an app gives one in its `layer`",
    "app.ts:6 a plugin's `secrets` is now `config`, a record of Config, and its parts receive `config`: each value is read with yield*",
    "app.ts:7 brick({ secrets }) is gone: give the app a ConfigProvider in its `layer`",
    "app.ts:8 import() of Brick: rename what it takes from the module by hand",
  ]);
});

test("rewrites the ts blocks of a page, with or without their import, and nothing else on it", () => {
  const { files, left } = run({
    "page.mdx": `Call \`defineService\`.

\`\`\`ts title="src/orders.ts"
import { crud, defineService } from "@brickkit/core";
export const orders = defineService("orders");
\`\`\`

- In a list:

  \`\`\`ts
  crud(orders, {});
  const other = defineService("other");
  \`\`\`

\`\`\`ts
brick;
const a = wall.brick(1);
defineAction({ name: "x" });
\`\`\`

\`\`\`sh
defineService
\`\`\`

\`\`\`ts
import { redis } from "@brickkit/core";
\`\`\`
`,
  });
  expect(files["page.mdx"]).toBe(`Call \`defineService\`.

\`\`\`ts title="src/orders.ts"
import * as Brick from "@brickkit/core";
export const orders = Brick.Service("orders");
\`\`\`

- In a list:

  \`\`\`ts
  Brick.crud(orders, {});
  const other = Brick.Service("other");
  \`\`\`

\`\`\`ts
brick;
const a = wall.brick(1);
defineAction({ name: "x" });
\`\`\`

\`\`\`sh
defineService
\`\`\`

\`\`\`ts
import * as Brick from "@brickkit/core";
\`\`\`
`);
  expect(left).toEqual([
    "page.mdx:18 defineAction: declare it on its service: service.action({ ... })",
  ]);
});

test("a block with a title imports the service of another", () => {
  const { files, left } = run({
    "page.mdx": `\`\`\`ts title="src/orders.ts"
${service}\`\`\`

\`\`\`ts title="src/jobs/part.ts"
${listener()}\`\`\`

\`\`\`ts title="src/app.ts"
import { brick } from "@brickkit/core";
import { part } from "./jobs/part";
import { orders } from "./orders";
export default brick({ services: [orders], events: { listeners: [part] } });
\`\`\`
`,
  });
  expect(left).toEqual([]);
  expect(files["page.mdx"]).toContain(`import { orders } from "../orders";
export const part = orders.listener({`);
  expect(files["page.mdx"]).toContain(`import "./jobs/part";
import { orders } from "./orders";
export default Brick.App({ services: [orders] });`);
});

test("the script writes the files, and a second run changes none", () => {
  const dir = mkdtempSync(join(tmpdir(), "brick-codemod-"));
  try {
    const file = join(dir, "app.ts");
    writeFileSync(
      file,
      `import { brick } from "@brickkit/core";\nexport default brick({});\n`,
    );
    const script = () =>
      Bun.spawnSync([
        process.execPath,
        join(import.meta.dir, "codemod-brick-names.ts"),
        dir,
      ]).stdout.toString();
    expect(filesOf([dir])).toHaveLength(1);
    expect(script()).toContain("1 files changed. 0 places left to you.");
    expect(readFileSync(file, "utf8")).toBe(
      `import * as Brick from "@brickkit/core";\nexport default Brick.App({});\n`,
    );
    expect(script()).toContain("0 files changed. 0 places left to you.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
