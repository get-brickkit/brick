import { expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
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
  expect(left).toEqual([]);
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
// were at commit d888efa5. CI clones without that commit, so they are copied
// here. No other file of the examples had a schedule.
const BEFORE = {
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
    const manifest = join(dir, "chat/package.json");
    writeFileSync(
      manifest,
      readFileSync(manifest, "utf8").replace(
        /\n.*"@brickkit\/schedules".*/,
        "",
      ),
    );

    const { changed, left } = codemod(
      filesOf([dir]).map((path) => ({
        path,
        text: readFileSync(path, "utf8"),
      })),
    );
    expect(left).toEqual([]);
    const all = [...changed, ...packagesFor(changed)];
    const names = all.map(([path]) =>
      relative(dir, path).replace(/^.*?(?=chat)/, ""),
    );
    expect(names.sort()).toEqual(
      [...Object.keys(BEFORE), "chat/package.json"].sort(),
    );
    for (const [path, text] of all) {
      const name = path.slice(path.indexOf("chat/"));
      expect(text).toBe(readFileSync(join(examples, name), "utf8"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
