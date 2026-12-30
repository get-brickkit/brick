import { expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { filesOf } from "./codemod-brick-names";
import { codemod, packagesFor } from "./codemod-packages";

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
/** Every line that the codemod leaves, by its file and line alone. */
const places = (left: string[]) => left.map((entry) => entry.split(" ")[0]);

test("moves a schedule of a service declared here or imported", () => {
  const { files, left } = run({
    "services/a/a.service.ts": `import * as Brick from "@brickkit/core";\nexport const a = Brick.Service("a");\nexport default a;\n`,
    "services/index.ts": `export * from "./a/a.service";\nexport { a as other } from "./a/a.service";\n`,
    "prune.ts": `import { a } from "./services/a/a.service";
import { a as renamed, other } from "./services";
import def from "@/a/a.service";

export const one = a.schedule({ name: "one", every: "1h", run: () => {} });
export const two = renamed.schedule(config);
export const three = other
  .schedule({
    name: "three",
    cron: "0 3 * * *",
    run: () => {},
  });
def.schedule({ name: "four", every: 1, run() {} });
`,
  });
  // `config` is declared nowhere, so it may hold `workflow`.
  expect(places(left)).toEqual(["prune.ts:6"]);
  expect(files["prune.ts"]).toBe(`import { a } from "./services/a/a.service";
import { a as renamed, other } from "./services";
import def from "@/a/a.service";
import { schedule } from "@brickkit/schedules";

export const one = schedule(a, { name: "one", every: "1h", run: () => {} });
export const two = schedule(renamed, config);
export const three = schedule(other, {
    name: "three",
    cron: "0 3 * * *",
    run: () => {},
  });
schedule(def, { name: "four", every: 1, run() {} });
`);
  expect(files["services/index.ts"]).toContain("export * from");
});

test("moves a schedule of the service a plugin's setup receives", () => {
  const { text, left } = one(`import * as Brick from "@brickkit/core";
import { ServicePlugin } from "@brickkit/core";

export const a = Brick.Plugin({
  name: "@acme/a",
  service: ({ service }) => {
    service.schedule({ name: "a", every: "1h", run: () => {} });
  },
  resource(context) {
    context.service.schedule({ name: "b", every: "1h", run: () => {} });
    const { service: host } = context;
    host.schedule({ name: "c", every: "1h", run: () => {} });
  },
});
export const b = ServicePlugin({
  name: "b",
  setup: ({ service }) => service.schedule({ name: "d", every: 1, run() {} }),
});
export const c = Brick.ResourcePlugin({
  name: "c",
  setup({ service }) {
    service.schedule({ name: "e", every: 1, run() {} });
  },
});
`);
  expect(left).toEqual([]);
  expect(text).not.toContain(".schedule(");
  for (const call of [
    `schedule(service, { name: "a"`,
    `schedule(context.service, { name: "b"`,
    `schedule(host, { name: "c"`,
    `schedule(service, { name: "d"`,
    `schedule(service, { name: "e"`,
  ])
    expect(text).toContain(call);
  expect(text).toContain(
    `import { ServicePlugin } from "@brickkit/core";\nimport { schedule } from "@brickkit/schedules";\n`,
  );
});

test("never changes a .schedule of something else", () => {
  const source = `import { Effect, Schedule } from "effect";
import { Queue } from "bullmq";
import * as Brick from "@brickkit/core";
import { cron } from "node-cron";

const queue = new Queue("q");
queue.schedule({ name: "a", every: "1h", run: () => {} });
cron.schedule("* * * * *", () => {});
Effect.schedule(Effect.void, Schedule.spaced("1 second"));
Effect.void.pipe(Effect.schedule(Schedule.once));
const planner = { schedule: (at: Date) => at };
planner.schedule(new Date());
export const a = Brick.Plugin({
  name: "@acme/a",
  app: ({ on }) => on("start", () => cron.schedule({ task: 1 })),
});
`;
  const { text, left } = one(source);
  expect(text).toBe(source);
  // These two look like a schedule of Brick, so a person is told.
  expect(places(left)).toEqual(["app.ts:7"]);
});

test("leaves what may be a service, and says where", () => {
  const source = `import { elsewhere } from "./not-given";
import { shared } from "@acme/services";
import * as Brick from "@brickkit/core";

export function add(service: Brick.AnyService, config: never) {
  service.schedule({ name: "a", every: "1h", run: () => {} });
  service.schedule(config);
}
elsewhere.schedule({ name: "b", cron: "0 1 * * *", run: () => {} });
shared.schedule({ ...options });
const real = Brick.Service("real");
const { schedule } = real;
export const bound = real.schedule.bind(real);
export const commented = real /* why */.schedule({ name: "c", every: 1, run() {} });
export const typed = real.schedule<never>({ name: "d", every: 1, run() {} });
`;
  const { text, left } = one(source);
  expect(text).toBe(source);
  expect(places(left)).toEqual(
    [6, 7, 9, 10, 12, 13, 14, 15].map((line) => `app.ts:${line}`),
  );
});

test("ends at two files that export everything from each other", () => {
  const { left } = run({
    "a.ts": `export * from "./b";\n`,
    "b.ts": `export * from "./a";\n`,
    "c.ts": `import { missing } from "./a";\nmissing.schedule({ name: "a", every: 1, run() {} });\n`,
  });
  expect(places(left)).toEqual(["c.ts:2"]);
});

test("prints a method taken out of a service by destructuring", () => {
  const source = `import * as Brick from "@brickkit/core";
export const a = Brick.Plugin({
  name: "@acme/a",
  service: ({ service }) => {
    const { schedule } = service;
    schedule({ name: "a", every: 1, run() {} });
  },
  resource(context) {
    const { schedule: every } = context.service;
    const { listSchedules } = context.service;
  },
});
const { schedule } = new Queue();
`;
  const { text, left } = one(source);
  expect(text).toBe(source);
  expect(places(left)).toEqual(["app.ts:5", "app.ts:9", "app.ts:10"]);
});

test("prints a config given to what may be a service, and nothing of a library", () => {
  const source = `import { Effect, Schedule } from "effect";
import { Queue } from "bullmq";
import { services } from "./not-given";

const svc = makeService();
svc.schedule(config);
makeService().schedule(config);
const picked = services.orders;
picked.schedule(configs.prune);
let later;
later.schedule(config);
const queue = new Queue("q");
queue.schedule(job);
const made = Queue.create();
made.schedule(job);
Effect.schedule(Schedule.once);
const policy = Schedule.spaced("1 second");
policy.schedule(job);
svc.schedule(Schedule.once);
svc.schedule(new Date());
svc.schedule("0 * * * *");
export function f(deps: Deps) {
  deps.queue.schedule(job);
}
`;
  const { text, left } = one(source);
  expect(text).toBe(source);
  expect(places(left)).toEqual([6, 7, 9, 11].map((line) => `app.ts:${line}`));
});

test("keeps the line prefix of an indented and of a quoted block", () => {
  const page = (prefix: string) =>
    [
      "```ts",
      'import * as Brick from "@brickkit/core";',
      "import {",
      "  scheduleTable,",
      "  App,",
      '} from "@brickkit/core";',
      'const a = Brick.Service("a");',
      "a.schedule({",
      '  name: "a", every: "1h", run: () => {},',
      "});",
      "```",
      "",
      "```ts",
      'const b = Brick.Service("b");',
      "",
      'b.schedule({ name: "b", every: 1, run() {} });',
      "b.listSchedules();",
      "```",
    ]
      .map((line) => (line ? prefix + line : prefix.trimEnd()))
      .join("\n");
  for (const prefix of ["  ", "> ", "  > "]) {
    const { files, left } = run({ "page.md": page(prefix) });
    expect(places(left)).toEqual(["page.md:17"]);
    const lines = files["page.md"]!.split("\n");
    expect(lines.filter((line) => !line.startsWith(prefix.trimEnd()))).toEqual(
      [],
    );
    expect(lines).toContain(
      `${prefix}import { schedule, scheduleTable } from "@brickkit/schedules";`,
    );
    expect(lines).toContain(`${prefix}schedule(a, {`);
    expect(lines).toContain(
      `${prefix}schedule(b, { name: "b", every: 1, run() {} });`,
    );
    expect(lines).toContain(`${prefix}  App,`);
  }
});

test("prints what nothing replaces one for one", () => {
  const { left } = one(`import * as Brick from "@brickkit/core";
import { needsOf, nextCron } from "@brickkit/core/host";
const a = Brick.Service("a");
a.listSchedules();
`);
  expect(places(left)).toEqual(["app.ts:2", "app.ts:4"]);
});

test("takes the names from the new package, under the names the file uses", () => {
  const { text, left } = one(`import {
  Service,
  scheduleTable,
  type Schedule as Planned,
  Database,
  type ScheduleRun,
} from "@brickkit/core";

export const t = scheduleTable("sqlite");
export type A = Planned | ScheduleRun | import("@brickkit/core").CronExpression;
export const s = Service("a", { database: Database("a", { tables: { t } }) });
`);
  expect(left).toEqual([]);
  expect(text).toBe(`import {
  Service,
  Database,
} from "@brickkit/core";
import { scheduleTable, type Schedule as Planned, type ScheduleRun } from "@brickkit/schedules";

export const t = scheduleTable("sqlite");
export type A = Planned | ScheduleRun | import("@brickkit/schedules").CronExpression;
export const s = Service("a", { database: Database("a", { tables: { t } }) });
`);
});

test("removes an import of core that is left empty or unused, and keeps one that is used", () => {
  const { files, left } = run({
    "named.ts": `import { scheduleTable } from '@brickkit/core'\nexport const t = scheduleTable('sqlite')\n`,
    "space.ts": `import * as Brick from "@brickkit/core";\n\nexport const t = Brick.scheduleTable("sqlite");\nexport type T = Brick.ScheduleTable;\n`,
    "types.ts": `import type * as B from "@brickkit/core";\nexport type T = B.ScheduleConfig | B.ScheduleRun;\n`,
    "only-types.ts": `import type { WorkflowScheduleRun } from "@brickkit/core";\nexport type T = WorkflowScheduleRun;\n`,
    "used.ts": `import * as Brick from "@brickkit/core";\nexport const t = Brick.scheduleTable("sqlite");\nexport const o = Brick.outboxTable("sqlite");\nexport type S = Brick.ScheduleState;\n`,
    "barrel.ts": `export { scheduleTable, type Schedule, App } from "@brickkit/core";\n`,
  });
  expect(left).toEqual([]);
  expect(files).toEqual({
    "named.ts": `import { scheduleTable } from '@brickkit/schedules'\nexport const t = scheduleTable('sqlite')\n`,
    "space.ts": `import { scheduleTable, type ScheduleTable } from "@brickkit/schedules";\n\nexport const t = scheduleTable("sqlite");\nexport type T = ScheduleTable;\n`,
    "types.ts": `import type { ScheduleConfig, ScheduleRun } from "@brickkit/schedules";\nexport type T = ScheduleConfig | ScheduleRun;\n`,
    "only-types.ts": `import type { WorkflowScheduleRun } from "@brickkit/schedules";\nexport type T = WorkflowScheduleRun;\n`,
    "used.ts": `import * as Brick from "@brickkit/core";\nimport { scheduleTable } from "@brickkit/schedules";\nexport const t = scheduleTable("sqlite");\nexport const o = Brick.outboxTable("sqlite");\nexport type S = Brick.ScheduleState;\n`,
    "barrel.ts": `export { App } from "@brickkit/core";\nexport { scheduleTable, type Schedule } from "@brickkit/schedules";\n`,
  });
});

test("keeps the closing line of a quoted block whose last import goes", () => {
  const page = `> \`\`\`ts
> import { schedule } from "@brickkit/schedules";
> import { scheduleTable } from "@brickkit/core";
> \`\`\`
`;
  const { files } = run({ "page.md": page });
  expect(files["page.md"]).toBe(`> \`\`\`ts
> import { schedule, scheduleTable } from "@brickkit/schedules";
> \`\`\`
`);
  // The closing line may have a shorter prefix.
  const shorter = page.replace(/> (`+\n)$/, ">$1");
  expect(shorter).not.toBe(page);
  expect(run({ "page.md": shorter }).files["page.md"]).toBe(files["page.md"]!);
});

test("says nothing of listSchedules on a client of another package", () => {
  const { left } = one(`import { Client } from "@temporalio/client";
const client = new Client();
client.listSchedules();
`);
  expect(left).toEqual([]);
});

test("keeps the comment of an imported name that stays", () => {
  const { text } = one(`import {
  scheduleTable,
  // The app.
  App,
} from "@brickkit/core";
export default App({ tables: scheduleTable("sqlite") });
`);
  expect(text).toContain("// The app.\n  App,\n} from");
  expect(text).toContain('import { scheduleTable } from "@brickkit/schedules"');
});

test("prints a config with a type on a value that may be a service", () => {
  const { left } = one(`import * as Brick from "@brickkit/core";
export const add = (service: Brick.AnyService) =>
  service.schedule({ name: "a", every: "1h", run } satisfies object);
`);
  expect(places(left)).toEqual(["app.ts:3"]);
});

test("leaves a re-export with a comment, which a rewrite would drop", () => {
  const text = `export {
  // The app.
  App,
  scheduleTable,
} from "@brickkit/core";
`;
  const result = one(text);
  expect(result.text).toBe(text);
  expect(places(result.left)).toEqual(["app.ts:1"]);
});

test("gives an alias to a name that would clash", () => {
  const { text, left } = one(`import * as Brick from "@brickkit/core";
import { Schedule } from "effect";

const a = Brick.Service("a");
export const schedules = Brick.scheduleTable("sqlite");
export const schedule = a.schedule({ name: "a", every: "1h", run: () => {} });
export const scheduleTable = 1;
export type S = Brick.Schedule | typeof Schedule;
`);
  expect(left).toEqual([]);
  expect(text).toBe(`import * as Brick from "@brickkit/core";
import { Schedule } from "effect";
import { schedule as brickSchedule, scheduleTable as brickScheduleTable, type Schedule as BrickSchedule } from "@brickkit/schedules";

const a = Brick.Service("a");
export const schedules = brickScheduleTable("sqlite");
export const schedule = brickSchedule(a, { name: "a", every: "1h", run: () => {} });
export const scheduleTable = 1;
export type S = BrickSchedule | typeof Schedule;
`);
});

test("leaves a call when no name for the function is free", () => {
  const source = `import * as Brick from "@brickkit/core";
const a = Brick.Service("a");
export function f(schedule: number, brickSchedule: number) {
  a.schedule({ name: "a", every: 1, run() {} });
}
`;
  const { text, left } = one(source);
  expect(text).toBe(source);
  expect(places(left)).toEqual(["app.ts:4"]);
});

test("uses the import of the package that the file has", () => {
  const { text } = one(`import * as Brick from "@brickkit/core";
import { schedule as every, scheduleTable } from "@brickkit/schedules";

const a = Brick.Service("a");
every(a, { name: "a", every: 1, run() {} });
a.schedule({ name: "b", every: 1, run() {} });
export const t: Brick.ScheduleTable = scheduleTable("sqlite");
`);
  expect(text)
    .toContain(`import { schedule as every, scheduleTable, type ScheduleTable } from "@brickkit/schedules";
`);
  expect(text).toContain(`every(a, { name: "b"`);
});

test("moves the ts blocks of a page, and reads a service from an earlier block", () => {
  const { files, left } = run({
    "page.md": `# Schedules

\`\`\`ts title="a.service.ts"
import * as Brick from "@brickkit/core";
export const a = Brick.Service("a");
\`\`\`

a.schedule in prose stays.

\`\`\`ts
a.schedule({ name: "a", every: "1h", run: () => {} });
const t = Brick.scheduleTable("sqlite");
\`\`\`

\`\`\`sh
brick schedules
\`\`\`
`,
  });
  expect(left).toEqual([]);
  expect(files["page.md"]).toContain(`\`\`\`ts
import { schedule, scheduleTable } from "@brickkit/schedules";

schedule(a, { name: "a", every: "1h", run: () => {} });
const t = scheduleTable("sqlite");
\`\`\``);
  expect(files["page.md"]).toContain("a.schedule in prose stays.");
});

test("makes the run of a listener or a schedule durable", () => {
  const { text, left } = one(`import * as Brick from "@brickkit/core";
import { schedule } from "@brickkit/schedules";

const a = Brick.Service("a", { uses: [Brick.WorkflowEngine.WorkflowEngine] });
export const b = a.listener({
  name: "b",
  on: a.events.made,
  // Kept.
  workflow: true,
  run: refund,
});
export const c = a.listener({ name: "c", on: "x", run, workflow: true });
export const d = a.listener({
  name: "d",
  on: "x",
  workflow: true,
  *run({ payload }) {
    yield* Brick.DurableClock.sleep(payload);
  },
});
export const e = schedule(a, {
  name: "e",
  every: "1h",
  run(input) {
    return Brick.Activity.make(input);
  },
  workflow: true,
});
export const f = a.schedule({ name: "f", cron: "0 1 * * *", workflow: true, run: Brick.Workflow.make });
export const g = a.listener({ name: "g", on: "x", workflow: false, run });
export const j = a.listener({ name: "j", on: "x", workflow: true as const, run });
export type H = typeof Brick.WorkflowEngine.WorkflowEngine | Brick.WorkflowEngineOptions | import("@brickkit/core").Workflow.Any;
export const i = Brick.workflowEngine(Brick.WORKFLOW_TABLE, Brick.DurableDeferred);
`);
  expect(left).toEqual([]);
  expect(text).toBe(`import * as Brick from "@brickkit/core";
import { schedule } from "@brickkit/schedules";
import { durable, WorkflowEngine, DurableClock, Activity, Workflow, type WorkflowEngineOptions, workflowEngine, WORKFLOW_TABLE, DurableDeferred } from "@brickkit/workflows";

const a = Brick.Service("a", { uses: [WorkflowEngine.WorkflowEngine] });
export const b = a.listener({
  name: "b",
  on: a.events.made,
  // Kept.
  run: durable(refund),
});
export const c = a.listener({ name: "c", on: "x", run: durable(run) });
export const d = a.listener({
  name: "d",
  on: "x",
  run: durable(function* ({ payload }) {
    yield* DurableClock.sleep(payload);
  }),
});
export const e = schedule(a, {
  name: "e",
  every: "1h",
  run: durable(function (input) {
    return Activity.make(input);
  }),
});
export const f = schedule(a, { name: "f", cron: "0 1 * * *", run: durable(Workflow.make) });
export const g = a.listener({ name: "g", on: "x", run });
export const j = a.listener({ name: "j", on: "x", run: durable(run) });
export type H = typeof WorkflowEngine.WorkflowEngine | WorkflowEngineOptions | import("@brickkit/workflows").Workflow.Any;
export const i = workflowEngine(WORKFLOW_TABLE, DurableDeferred);
`);
});

test("prints a workflow that it cannot make durable", () => {
  const source = `import * as Brick from "@brickkit/core";
import { base } from "./base";

const a = Brick.Service("a");
const config = { name: "b", on: "x", workflow: true, run };
a.listener(config);
a.listener({ name: "c", on: "x", workflow: flag, run });
a.listener({ name: "d", on: "x", workflow: true, run: async () => {} });
a.listener({ name: "e", on: "x", workflow: true, async run() {} });
a.listener({ ...base, name: "f", on: "x", run });
a.listener({ name: "g", on: "x", workflow: true });
export const h = { build: { trim: { remove: ["brick:workflows"] } } };
`;
  const { text, left } = one(source);
  expect(text).toBe(source);
  expect(places(left)).toEqual(
    [5, 6, 7, 8, 9, 10, 11, 12].map((line) => `app.ts:${line}`),
  );
});

test("rewrites a config only where the call is certainly Brick's", () => {
  const source = `import { Queue } from "q";

const x = new Queue();
x.listener({ on: "a", run, workflow: true });
x.listener({ on: "a", run, workflow: false });
x.schedule({ every: 1, run, workflow: true });
`;
  const { text, left } = one(source);
  expect(text).toBe(source);
  // `.schedule` is printed for the move to a function too.
  expect([...new Set(places(left))]).toEqual(
    [4, 5, 6].map((line) => `app.ts:${line}`),
  );
});

test("takes a schedule of @brickkit/schedules as Brick's, whatever its service", () => {
  const { text, left } = one(`import * as S from "@brickkit/schedules";
import { orders } from "not-given";

S.schedule(orders, { name: "a", every: 1, run, workflow: false });
`);
  expect(left).toEqual([]);
  expect(text).toContain(`{ name: "a", every: 1, run }`);
});

test("keeps a workflow: false that overrides a spread", () => {
  const source = `import * as Brick from "@brickkit/core";
import { base } from "./base";

const a = Brick.Service("a");
a.listener({ ...base, name: "b", workflow: false, on: "x", run });
`;
  const { text, left } = one(source);
  expect(text).toBe(source);
  expect(places(left)).toEqual(["app.ts:5"]);
});

test("wraps a `durable` that is not the one of @brickkit/workflows", () => {
  const { text, left } = one(`import * as Brick from "@brickkit/core";
import { durable } from "./helpers";

const a = Brick.Service("a");
a.listener({ name: "b", on: "x", workflow: true, run: durable(work) });
`);
  expect(left).toEqual([]);
  expect(text).toContain(
    `import { durable as brickDurable } from "@brickkit/workflows";`,
  );
  expect(text).toContain(`run: brickDurable(durable(work)) });`);
});

test("says nothing of a config that cannot hold workflow", () => {
  const { left } = one(`import * as Brick from "@brickkit/core";

const a = Brick.Service("a");
const shared = { concurrency: 1 };
const config = { ...shared, name: "b", on: "x", run, ...(limit ? { rateLimit: limit } : {}) };
a.listener(config);
a.listener({ ...(limit && { rateLimit: limit }), name: "c", on: "x", run });
export const definition = { name: "d", workflow: true };
`);
  expect(left).toEqual([]);
});

test("reads a name of a page from the nearest block that declares it", () => {
  const page = `\`\`\`ts
import * as Brick from "@brickkit/core";
const a = Brick.Service("a");
\`\`\`

\`\`\`ts
import { Queue } from "bullmq";
const a = new Queue("a");
\`\`\`

\`\`\`ts
a.schedule({ name: "a" });
\`\`\`
`;
  const { files, left } = run({ "page.md": page });
  expect(files["page.md"]).toBe(page);
  expect(left).toEqual([]);
});

test("leaves an import that moves whole and has a comment", () => {
  const source = `import {
  // The table.
  scheduleTable,
} from "@brickkit/core";
export const t = scheduleTable("sqlite");
`;
  const { text, left } = one(source);
  expect(text).toBe(source);
  expect(places(left)).toEqual(["app.ts:1"]);
});

test("puts a new import outside the comments of its neighbours", () => {
  const { files } = run({
    "after.ts": `import * as Brick from "@brickkit/core"; // The framework.
export const t = Brick.scheduleTable("sqlite");
export const app = Brick.App;
`,
    "first.md": `\`\`\`ts
// The table.
export const t = Brick.scheduleTable("sqlite");
\`\`\`
`,
  });
  expect(files["after.ts"]).toStartWith(
    `import * as Brick from "@brickkit/core"; // The framework.\nimport { scheduleTable } from "@brickkit/schedules";\n`,
  );
  expect(files["first.md"]).toStartWith(
    `\`\`\`ts\nimport { scheduleTable } from "@brickkit/schedules";\n\n// The table.\nexport const t`,
  );
});

test("moves files of a service into its uses, under a free name", () => {
  const { text, left } = one(`import * as Brick from "@brickkit/core";

// Receipts of an order.
const files = Brick.Files("receipts", { driver: Brick.s3({ local: "x" }) });
export const a = Brick.Service("a", { files: [files] });
export const b = Brick.Service("b", { uses: [db], files: [files] });
export const key = Layer.succeed(files.Driver)(Brick.s3({ local: "y" }));
export type Kept = Brick.Files<"receipts"> | Brick.StoredFile;
export type Made = ReturnType<typeof Brick.Files>;
`);
  expect(left).toEqual([]);
  expect(text).toBe(`import * as Brick from "@brickkit/core";
import { files as brickFiles, s3, type Files, type StoredFile } from "@brickkit/files";

// Receipts of an order.
const files = brickFiles("receipts", { driver: s3({ local: "x" }) });
export const a = Brick.Service("a", { uses: [files] });
export const b = Brick.Service("b", { uses: [db, files] });
export const key = Layer.succeed(files)(s3({ local: "y" }));
export type Kept = Files<"receipts"> | StoredFile;
export type Made = ReturnType<typeof brickFiles>;
`);
});

test("moves a named or aliased import of Files", () => {
  const { files, left } = run({
    "a.ts": `import { Files, Service } from "@brickkit/core";
export const r = Files("r");
export const keep = (of: Files<"r">) => of.in("t");
export const s = Service("s", { files: [r] });
`,
    "b.ts": `import { Files as Place } from "@brickkit/core";
import { r } from "./a";
export const p = Place("p");
export const keys = [p.Driver, r.Driver];
`,
  });
  expect(left).toEqual([]);
  expect(files["a.ts"]).toBe(`import { Service } from "@brickkit/core";
import { type Files, files } from "@brickkit/files";
export const r = files("r");
export const keep = (of: Files<"r">) => of.in("t");
export const s = Service("s", { uses: [r] });
`);
  expect(files["b.ts"]).toBe(`import { files as Place } from "@brickkit/files";
import { r } from "./a";
export const p = Place("p");
export const keys = [p, r];
`);
});

test("prints what only a person can move of the files", () => {
  const { text, left } = one(`import * as Brick from "@brickkit/core";
import { type FileStorage } from "@brickkit/core";
export { Files } from "@brickkit/core";

const driver = Brick.s3({ bucket: "b" });
export const storage = Brick.Storage({ driver });
export const cache = Brick.Storage({ driver: Brick.memory() });
export const a = Brick.Service("a", { uses, files: [receipts] });
export const b = Brick.Service("b", { ...rest, files: [receipts] });
export const app = Brick.App({ files: [storage] });
export const c: Brick.StorageOf<typeof driver> = storage;
export const d: Brick.StorageDriver = driver;
export const config = { trim: { remove: ["brick:files"] } };
`);
  expect(places(left)).toEqual(
    [2, 3, 6, 8, 9, 10, 11, 12, 13].map((line) => `app.ts:${line}`),
  );
  expect(text).toContain("Brick.Storage({ driver });");
});

test("moves a listener, a schedule, a workflow and files of one file at once", () => {
  const { text, left } = one(`import * as Brick from "@brickkit/core";

export const receipts = Brick.Files("receipts");
export const orders = Brick.Service("orders", { files: [receipts] });
orders.listener({ name: "a", on: "x", workflow: true, run: function* () {} });
orders.schedule({ name: "b", every: "1h", run: () => {} });
export const c = Brick.Workflow.make({ name: "c" });
`);
  expect(left).toEqual([]);
  expect(text).toBe(`import * as Brick from "@brickkit/core";
import { schedule } from "@brickkit/schedules";
import { durable, Workflow } from "@brickkit/workflows";
import { files } from "@brickkit/files";

export const receipts = files("receipts");
export const orders = Brick.Service("orders", { uses: [receipts] });
orders.listener({ name: "a", on: "x", run: durable(function* () {}) });
schedule(orders, { name: "b", every: "1h", run: () => {} });
export const c = Workflow.make({ name: "c" });
`);
});

test("adds the package beside core in the nearest package.json that lists it", () => {
  const dir = mkdtempSync(join(tmpdir(), "brick-codemod-packages-"));
  try {
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    };
    write(
      "package.json",
      `{\n  "devDependencies": {\n    "@brickkit/core": "^0.21.0"\n  }\n}\n`,
    );
    write("src/package.json", `{ "type": "module" }\n`);
    write(
      "other/package.json",
      `{"dependencies":{"@brickkit/core":"workspace:*","@brickkit/schedules":"workspace:*"}}`,
    );
    const moved = `import { schedule } from "@brickkit/schedules";\n`;
    const changed = (path: string) =>
      new Map([[join(dir, path), moved] as const]);
    expect([...packagesFor(changed("src/a.ts"))]).toEqual([
      [
        join(dir, "package.json"),
        `{\n  "devDependencies": {\n    "@brickkit/core": "^0.21.0",\n    "@brickkit/schedules": "^0.21.0"\n  }\n}\n`,
      ],
    ]);
    expect(packagesFor(changed("other/a.ts")).size).toBe(0);
    // Its path is that of core.
    write(
      "linked/package.json",
      `{"dependencies":{"@brickkit/core":"file:../core"}}`,
    );
    expect(packagesFor(changed("linked/a.ts")).size).toBe(0);
    expect(packagesFor(changed("docs.md")).size).toBe(0);
    expect(packagesFor(new Map([[join(dir, "a.ts"), "x"]])).size).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The files of the examples that 0.21 wrote and this release changes, as they
// were in 0.21. CI clones without that history, so they are copied here. No
// other file of the examples had a schedule, a workflow, a webhook or a socket.
const BEFORE = {
  "billing/src/services/billing/webhooks/stripe.webhook.ts": `import * as Brick from "@brickkit/core";
import { Effect } from "effect";
import { stripeWebhookSecret } from "../../../secrets";
import { billing } from "../billing.service";
import { recordSubscription } from "../stripe/record-subscription";
import { isHandledEvent, StripeEvent } from "../stripe/stripe-event";

export const stripe = billing.webhook({
  name: "stripe",
  verify: Brick.stripeSignature({ secret: stripeWebhookSecret }),
  input: StripeEvent,
  eventId: ({ input }) => Effect.succeed(input.id),
  execute: function* ({ input, ctx }) {
    if (!isHandledEvent(input)) return;
    switch (input.type) {
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
        yield* recordSubscription(ctx.db, input.data.object, input.created);
        break;
      case "invoice.payment_failed": {
        const { id: invoiceId, customer_email: email } = input.data.object;
        if (email === null) {
          yield* Effect.logWarning(
            \`Invoice \${invoiceId} has no customer email, so no dunning email goes out\`,
          );
          break;
        }
        yield* Brick.emitEvent(billing.events.paymentFailed, {
          eventId: input.id,
          invoiceId,
          email,
        });
        break;
      }
    }
  },
});
`,
  "chat/src/services/chat/sockets/live.socket.ts": `import { Forbidden } from "@brickkit/core";
import { eq } from "drizzle-orm";
import { Schema } from "effect";
import { chat } from "../chat.service";
import { allowChatter, Chatter } from "../chatter";
import { Message } from "../message";
import { RoomId } from "../room-id";
import { rooms } from "../resources/room/rooms.table";

const ROOM_PREFIX = "room:";

export const roomChannel = (roomId: string) => \`\${ROOM_PREFIX}\${roomId}\`;

const Typing = Schema.Struct({
  roomId: RoomId,
  nickname: Schema.String,
});

export const live = chat.socket({
  name: "live",
  input: { typing: Schema.Struct({ roomId: RoomId }) },
  output: { message: Message, typing: Typing },
  guard: () => allowChatter,
  join: function* ({ ctx, room }) {
    if (!room.startsWith(ROOM_PREFIX)) return false;
    const [found] = yield* ctx.db
      .select({ id: rooms.id })
      .from(rooms)
      .where(eq(rooms.id, room.slice(ROOM_PREFIX.length)));
    return found !== undefined;
  },
  handlers: {
    typing: function* ({ input, socket }) {
      if (!socket.rooms.has(roomChannel(input.roomId)))
        return yield* new Forbidden({ message: "Join the room first" });
      const { nickname } = yield* Chatter;
      yield* socket.emit(roomChannel(input.roomId), "typing", {
        roomId: input.roomId,
        nickname,
      });
    },
  },
});
`,
  "chat/src/services/chat/tables/schedules.table.ts": `import * as Brick from "@brickkit/core";

export const schedules = Brick.scheduleTable("sqlite");
`,
  "chat/src/services/chat/schedules/prune-messages.schedule.ts": `import { inArray, lt } from "drizzle-orm";
import { Clock, Effect } from "effect";
import { chat } from "../chat.service";
import { messages } from "../tables/messages.table";

const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH_SIZE = 1000;

export const pruneMessages = chat.schedule({
  name: "prune-messages",
  every: "1h",
  run: function* ({ ctx: { db, config } }) {
    const now = yield* Clock.currentTimeMillis;
    const expired = lt(messages.postedAt, now - config.retentionDays * DAY_MS);
    let total = 0;
    for (;;) {
      const deleted = yield* db
        .delete(messages)
        .where(
          inArray(
            messages.id,
            db
              .select({ id: messages.id })
              .from(messages)
              .where(expired)
              .limit(BATCH_SIZE),
          ),
        )
        .returning({ id: messages.id });
      total += deleted.length;
      if (deleted.length < BATCH_SIZE) break;
    }
    yield* Effect.log(\`Pruned \${total} messages\`);
  },
});
`,
  "booking/src/booking-app.ts": `import * as Brick from "@brickkit/core";
import { Layer } from "effect";
import type { Email } from "./email";
import { adminKey } from "./secrets";
import { database, scheduling } from "./services/scheduling/scheduling.service";

const migrated = Layer.effectDiscard(
  Brick.migrateDatabase(database, "./drizzle/scheduling"),
).pipe(Layer.provide(database.layer));

export const bookingApp = (email: Layer.Layer<Email>) => ({
  services: [scheduling],
  config: { adminKey },
  storage: Brick.Storage({ driver: Brick.memory() }),
  layer: Layer.mergeAll(migrated, email, Brick.workflowEngine(database)),
});
`,
  "booking/src/services/scheduling/scheduling.service.ts": `import * as Brick from "@brickkit/core";
import { AdminKey } from "../../admin";
import { Email } from "../../email";
import { databaseFile } from "../../secrets";
import { eventTypes } from "./resources/event-type/event-type.table";
import { hosts } from "./resources/host/host.table";
import { schedulingEvents } from "./scheduling.events";
import { auditLines } from "./tables/audit-line.table";
import { bookings } from "./tables/booking.table";
import { outbox } from "./tables/outbox.table";

export const database = Brick.Database("scheduling", {
  sqlite: databaseFile,
  tables: { hosts, eventTypes, bookings, auditLines, outbox },
});

export const scheduling = Brick.Service("scheduling", {
  database,
  middleware: [AdminKey],
  events: schedulingEvents,
  uses: [Email, Brick.WorkflowEngine.WorkflowEngine],
});
`,
  "booking/src/services/scheduling/listeners/send-reminder.listener.ts": `import * as Brick from "@brickkit/core";
import { eq } from "drizzle-orm";
import { Clock, Duration, Effect, Schedule } from "effect";
import { Email } from "../../../email";
import { ReminderFailed } from "../errors";
import { eventTypes } from "../resources/event-type/event-type.table";
import { database, scheduling } from "../scheduling.service";
import { DAY } from "../slots";
import { bookings } from "../tables/booking.table";

const remind = (bookingId: string) =>
  Effect.gen(function* () {
    const db = yield* database.Database;
    const email = yield* Email;
    const [booking] = yield* db
      .select({
        status: bookings.status,
        guestEmail: bookings.guestEmail,
        startsAt: bookings.startsAt,
        title: eventTypes.title,
      })
      .from(bookings)
      .innerJoin(eventTypes, eq(bookings.eventTypeId, eventTypes.id))
      .where(eq(bookings.id, bookingId));
    if (!booking || booking.status === "cancelled") return;
    yield* email.send({
      to: booking.guestEmail,
      subject: \`Reminder: \${booking.title} at \${booking.startsAt.toISOString()}\`,
    });
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ReminderFailed({
          message: \`Could not send the reminder for booking \${bookingId}: \${String(cause)}\`,
        }),
    ),
    Effect.retry({
      schedule: Schedule.exponential("1 second"),
      times: 4,
    }),
  );

export const sendReminder = scheduling.listener({
  name: "send-reminder",
  on: scheduling.events.bookingCreated,
  workflow: true,
  run: function* ({ payload }) {
    const now = yield* Clock.currentTimeMillis;
    const wait = Date.parse(payload.startsAt) - DAY - now;
    yield* Brick.DurableClock.sleep({
      name: "until-reminder",
      duration: Duration.millis(Math.max(0, wait)),
    });
    yield* Brick.Activity.make({
      name: "send-reminder",
      error: ReminderFailed,
      execute: remind(payload.bookingId),
    });
  },
});
`,
};

test("turns the three examples of 0.21 into those of today", () => {
  const examples = join(import.meta.dir, "../examples");
  const dir = mkdtempSync(join(tmpdir(), "brick-codemod-examples-"));
  try {
    cpSync(examples, dir, {
      recursive: true,
      filter: (path) => !/\/(node_modules|\.data)$/.test(path),
    });
    for (const [path, text] of Object.entries(BEFORE))
      writeFileSync(join(dir, path), text);
    const manifests = ["billing", "booking", "chat"].map(
      (name) => `${name}/package.json`,
    );
    for (const name of manifests) {
      const manifest = join(dir, name);
      writeFileSync(
        manifest,
        readFileSync(manifest, "utf8").replace(
          /\n.*"@brickkit\/(schedules|workflows|webhooks|sockets)".*/g,
          "",
        ),
      );
    }

    const { changed, left } = codemod(
      filesOf([dir]).map((path) => ({
        path,
        text: readFileSync(path, "utf8"),
      })),
    );
    expect(left).toEqual([]);
    const all = [...changed, ...packagesFor(changed)];
    const names = all.map(([path]) =>
      relative(dir, path).replace(/^.*?(?=billing|booking|chat)/, ""),
    );
    expect(names.sort()).toEqual([...Object.keys(BEFORE), ...manifests].sort());
    for (const [path, text] of all) {
      const name = /(billing|booking|chat)\/.*$/.exec(path)![0];
      expect(text).toBe(readFileSync(join(examples, name), "utf8"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prints a storage whose driver is chosen between two s3(), and an export of Files", () => {
  const { left } = one(`import { Files, s3, Storage } from "@brickkit/core";
export const storage = Storage({ driver: live ? s3() : s3({ local: "./data" }) });
export const receipts = Files("receipts");
export { Files };
`);
  expect(places(left)).toEqual(["app.ts:2", "app.ts:4"]);
});

test("leaves the files of a service whose options have a spread", () => {
  const { left } = one(`import * as Brick from "@brickkit/core";
import { r, Db, o } from "./parts";
export const a = Brick.Service("a", { files: [r], uses: [Db], ...o });
export const b = Brick.Service("b", { ...o, files: [r] });
`);
  expect(places(left)).toEqual(["app.ts:3", "app.ts:4"]);
});

test("moves a webhook of a service and its verifiers, as it does a schedule", () => {
  const { text, left } = one(`import * as Brick from "@brickkit/core";
import { stripeSignature, type WebhookVerifier } from "@brickkit/core";

const a = Brick.Service("a");
export const b = a.webhook({
  name: "b",
  verify: stripeSignature({ secret }),
  execute: () => {},
});
export const verify: WebhookVerifier = Brick.hmacSignature({ secret });
export type S = Brick.WebhookSecretLookup | Brick.TwilioSignatureOptions;
export const is = Brick.isWebhook(b);
export const config = { trim: { remove: ["brick:webhooks"] } };
export function add(service: Brick.AnyService) {
  service.webhook({ name: "c", verify, execute: () => {} });
}
queue.webhook({ name: "d", run: () => {} });
`);
  expect(places(left)).toEqual(["app.ts:13", "app.ts:15"]);
  expect(text).toStartWith(`import * as Brick from "@brickkit/core";
import { webhook, hmacSignature, type WebhookSecretLookup, type TwilioSignatureOptions, stripeSignature, type WebhookVerifier } from "@brickkit/webhooks";
`);
  expect(text).toContain(`export const b = webhook(a, {\n  name: "b",`);
  expect(text).toContain("Brick.isWebhook(b)");
});

test("moves the sockets of a service, under their names beside a handler's `socket`", () => {
  const { text, left } = one(`import * as Brick from "@brickkit/core";
import { localBroker, SocketDenied, type SocketConfig } from "@brickkit/core";

const a = Brick.Service("a");
export const live = a.socket({
  name: "live",
  handlers: { say: ({ socket }) => socket.emit("x", "y", 1) },
});
export const media = a.rawSocket({ name: "media", message: () => {} });
export const broker = Brick.redisBroker();
export const config = { trim: { remove: ["brick:sockets"] } };
export function add(service: Brick.AnyService) {
  service.socket({ name: "c", input, output, handlers });
  service.rawSocket({ name: "d", message });
  return [a.listSockets(), a.listRawSockets()];
}
io.socket({ name: "e" });
client.socket("/live");
`);
  expect(places(left)).toEqual([
    "app.ts:11",
    "app.ts:13",
    "app.ts:14",
    "app.ts:15",
    "app.ts:15",
  ]);
  expect(text).toContain(
    `import { socket, rawSocket, redisBroker, localBroker, SocketDenied, type SocketConfig } from "@brickkit/sockets";`,
  );
  expect(text).toContain(`export const live = socket(a, {\n  name: "live",`);
  expect(text).toContain(`export const media = rawSocket(a, { name: "media",`);
  expect(text).toContain("export const broker = redisBroker();");
});

test("gives a socket another name where `socket` is something else", () => {
  const { text } = one(`import * as Brick from "@brickkit/core";
const a = Brick.Service("a");
const socket = new WebSocket(url);
export const live = a.socket({ name: "live" });
`);
  expect(text).toContain("export const live = brickSocket(a, {");
});

test("moves `telemetry: { otlp }` of Brick.App into its `use`, as it is written", () => {
  const { text, left } = one(`import * as Brick from "@brickkit/core";

export default Brick.App({
  services: [],
  // Where the traces go.
  telemetry: {
    // The collector.
    otlp: { url: "http://localhost:4318/v1/traces" }, // dev
  },
});
`);
  expect(left).toEqual([]);
  expect(text).toBe(`import * as Brick from "@brickkit/core";
import { telemetry } from "@brickkit/telemetry";

export default Brick.App({
  services: [],
  // Where the traces go.
  use: [telemetry({
    // The collector.
    otlp: { url: "http://localhost:4318/v1/traces" }, // dev
  })],
});
`);
});

test("joins the `use` that is a list, with the names inside already moved", () => {
  const { text, left } =
    one(`import { App, type OtlpOptions } from "@brickkit/core";
import * as Brick from "@brickkit/core";
const otlp: OtlpOptions = { url: "u" };
const telemetry = 1;
export const a = App({ services: [], use: [sentry()], telemetry: { otlp } });
export const b = App({
  services: [],
  telemetry: { otlp: true } as Brick.TelemetryOptions,
  use: [],
});
`);
  expect(left).toEqual([]);
  expect(text).toContain(
    `import { type TelemetryOptions, telemetry as brickTelemetry, type OtlpOptions } from "@brickkit/telemetry";`,
  );
  expect(text).toContain(
    "export const a = App({ services: [], use: [sentry(), brickTelemetry({ otlp })] });",
  );
  expect(text).toContain(
    "  use: [brickTelemetry({ otlp: true } as TelemetryOptions)],\n});",
  );
});

test("removes a `telemetry` that records for nobody, and says what that means", () => {
  const { text, left } = one(`import * as Brick from "@brickkit/core";
export const a = Brick.App({ services: [], telemetry: true });
export const b = Brick.App({ services: [], telemetry: false });
export const c = Brick.App({ services: [], telemetry: {} });
export const config = { build: { trim: { remove: ["brick:telemetry"] } } };
`);
  expect(places(left)).toEqual(["app.ts:2", "app.ts:3", "app.ts:4"]);
  expect(left[0]).toContain("record them by themselves");
  expect(left[1]).toContain("except under `brick dev`");
  expect(text).not.toContain("telemetry:");
  expect(text).not.toContain("@brickkit/telemetry");
  expect(text).toContain(`remove: ["brick:telemetry"]`);
});

test("reads a `telemetry` behind a cast, in it and around the options", () => {
  const { text, left } = one(`import * as Brick from "@brickkit/core";
export const a = Brick.App({ services: [], telemetry: {} as Brick.TelemetryOptions, prefix: "/x" });
export const b = Brick.App(({ services: [], telemetry: { otlp: true } } satisfies Brick.AppOptions));
`);
  expect(places(left)).toEqual(["app.ts:2"]);
  expect(text).toContain('App({ services: [], prefix: "/x" })');
  expect(text).toContain("use: [telemetry({ otlp: true })]");
});

test("prints a `telemetry` that it cannot move", () => {
  const source = `import * as Brick from "@brickkit/core";
import { base, options, traces, on } from "./not-given";
let later = { url: "u" };
Brick.App({ services: [], telemetry: traces });
Brick.App({ services: [], telemetry });
Brick.App({ services: [], telemetry: on ? { otlp: true } : false });
Brick.App({ services: [], telemetry: { otlp: on ? { url: "u" } : undefined } });
Brick.App({ services: [], telemetry: { otlp: options.otlp } });
Brick.App({ services: [], telemetry: { otlp: later } });
Brick.App({ services: [], telemetry: { ...base } });
Brick.App({ services: [], telemetry: { otlp: true }, ...base });
Brick.App({ services: [], telemetry: { otlp: true }, use: base.use });
const own = { telemetry: true };
Brick.App({ services: [], ...own });
export const apart = { services: [], telemetry: { otlp: true } };
createApp({ telemetry: true });
Brick.App(options);
`;
  const { text, left } = one(source);
  expect(places(left)).toEqual(
    [4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 15].map((line) => `app.ts:${line}`),
  );
  expect(text).toBe(source);
});

/** An app of 0.21 with something of each package, over several files. */
const APP = {
  "db.ts": `import * as Brick from "@brickkit/core";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";

export const notes = sqliteTable("notes", { id: text("id").primaryKey() });
export const database = Brick.Database("notes", {
  sqlite: ":memory:",
  tables: {
    notes,
    outbox: Brick.outboxTable("sqlite"),
    schedules: Brick.scheduleTable("sqlite"),
  },
});
`,
  "notes.service.ts": `import * as Brick from "@brickkit/core";
import { Effect, Schema } from "effect";
import { database } from "./db";

export const receipts = Brick.Files("receipts", {
  driver: Brick.s3({ local: "./data" }),
});
export const notes = Brick.Service("notes", {
  database,
  uses: [Brick.WorkflowEngine.WorkflowEngine],
  files: [receipts],
  events: { made: Schema.Struct({ id: Schema.String }) },
});
export const clean = notes.schedule({
  name: "clean",
  every: "1h",
  run: () => receipts.in("a").delete("b"),
});
export const welcome = notes.listener({
  name: "welcome",
  on: notes.events.made,
  workflow: true,
  run: function* ({ payload }) {
    yield* Brick.DurableClock.sleep({ name: "wait", duration: "1 hour" });
    yield* Effect.log(payload.id);
  },
});
export const hook = notes.webhook({
  name: "hook",
  input: Schema.Struct({}),
  verify: Brick.hmacSignature({ secret: "s", header: "x-signature" }),
  execute: () => Effect.succeed({ ok: true }),
});
`,
  "live.ts": `import * as Brick from "@brickkit/core";
import { Effect, Schema } from "effect";
import { notes } from "./notes.service";

export const live = notes.socket({
  name: "live",
  input: { say: Schema.String },
  output: { said: Schema.String },
  handlers: {
    *say({ input, socket }) {
      yield* socket.emit("room", "said", input);
    },
  },
});
export const raw = notes.rawSocket({ name: "raw", message: () => Effect.void });
export const broker: Brick.SocketBroker = Brick.localBroker();
`,
  "app.ts": `import * as Brick from "@brickkit/core";
import { database } from "./db";
import "./live";
import { notes } from "./notes.service";

const traces: Brick.OtlpOptions = { url: "http://localhost:4318/v1/traces" };

export default Brick.App({
  services: [notes],
  layer: Brick.workflowEngine(database),
  telemetry: { otlp: traces },
});
`,
};

test("moves an app of all six packages into one that typechecks", () => {
  const root = join(import.meta.dir, "..");
  if (!existsSync(join(root, "packages/core/dist/index.d.ts")))
    throw new Error("Build the packages first: bun run build");
  const { files, left } = run(APP);
  expect(left).toEqual([]);
  // The temporary folder of macOS is behind a symlink, which tsc does not like.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "brick-codemod-app-")));
  try {
    const link = (name: string, to: string) => {
      const at = join(dir, "node_modules", name);
      mkdirSync(dirname(at), { recursive: true });
      symlinkSync(join(root, "packages", to), at);
    };
    for (const name of [
      "core",
      "files",
      "schedules",
      "sockets",
      "telemetry",
      "webhooks",
      "workflows",
    ])
      link(`@brickkit/${name}`, name);
    for (const name of ["effect", "drizzle-orm"])
      link(name, `core/node_modules/${name}`);
    for (const [name, text] of Object.entries(files))
      writeFileSync(join(dir, name), text);
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ESNext",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          skipLibCheck: true,
          types: [],
          noEmit: true,
        },
        files: Object.keys(files),
      }),
    );
    const tsc = Bun.spawnSync(
      [join(root, "node_modules/.bin/tsc"), "-p", dir],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    expect(tsc.stdout.toString() + tsc.stderr.toString()).toBe("");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
