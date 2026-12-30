// The package beside core: what an app without it carries, what an older app left, and what two copies of it do.
import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import * as Brick from "../../core/src";
import { schedule, scheduleTable } from "../src";

// In this folder, so a copy and a bundle resolve core as the tests do.
const dir = mkdtempSync(join(import.meta.dir, ".package-test-"));
const folder = mkdtempSync(join(tmpdir(), "brick-schedules-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(folder, { recursive: true, force: true });
});

const silent = { requestLogging: false, docs: false } as const;
const manual = { events: { dispatch: { timer: false } } } as const;

async function inputsOf(source: string) {
  const entry = join(dir, "app.ts");
  writeFileSync(entry, source);
  const built = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    metafile: true,
    external: ["@effect/sql-*", "drizzle-orm/effect-*"],
  });
  // Relative to the folder the tests run in.
  return Object.keys(built.metafile!.inputs).map((file) => resolve(file));
}

it("loads one copy of core: the package declares on what the tests import", async () => {
  expect((await import("@brickkit/core")).Service).toBe(Brick.Service);
  const inputs = await inputsOf(
    `import * as Brick from "@brickkit/core";
     import { schedule } from "@brickkit/schedules";
     schedule(Brick.Service("a"), { name: "a", every: "1h", run: () => null as never });`,
  );
  expect(inputs.filter((file) => file.includes("schedules/src/"))).not.toEqual(
    [],
  );
  expect(inputs.filter((file) => file.includes("core/src/"))).not.toEqual([]);
  expect(inputs.filter((file) => file.includes("core/dist/"))).toEqual([]);
});

it("is not in the bundle of an app without a schedule", async () => {
  const inputs = await inputsOf(
    `import * as Brick from "@brickkit/core";
     export default Brick.App({ services: [Brick.Service("a")] });`,
  );
  expect(inputs.filter((file) => /schedules\/(src|dist)\//.test(file))).toEqual(
    [],
  );
});

/** The table as an app's migration of 0.21 made it, with the row of a schedule that is due. */
function leftBy021(file: string) {
  const db = new Database(file);
  db.run(`create table brick_schedules (
    name text primary key,
    spec text not null,
    slot integer not null,
    next_at integer not null,
    attempts integer not null default 0,
    "trigger" text not null,
    run_id text,
    started_at integer,
    lease_until integer,
    last_success_at integer,
    runs text not null
  )`);
  const slot = Date.UTC(2026, 0, 1);
  db.run(
    `insert into brick_schedules values ('report', 'every 3600000', ?, ?, 0, 'schedule', null, null, null, null, '[]')`,
    [slot, slot],
  );
  db.close();
}

function appOn(file: string, define: (service: Brick.AnyService) => void) {
  const database = Brick.Database("jobs", {
    sqlite: file,
    tables: { schedules: scheduleTable("sqlite") },
  });
  const service = Brick.Service("jobs", { database });
  define(service);
  return Brick.App({ services: [service], ...silent, ...manual });
}

it("picks up a row that 0.21 wrote", async () => {
  const file = join(folder, "old.db");
  leftBy021(file);
  const slots: string[] = [];
  const app = appOn(file, (service) =>
    schedule(service, {
      name: "report",
      every: "1h",
      run: ({ slot }) => Effect.sync(() => void slots.push(slot)),
    }),
  );
  try {
    expect(await app.events!.schedules!.drain()).toBe(1);
    expect(slots).toEqual(["2026-01-01T00:00:00.000Z"]);
  } finally {
    await app.stop();
  }
});

it("makes one scheduler of two copies of the package", async () => {
  cpSync(join(import.meta.dir, "../src"), join(dir, "src"), {
    recursive: true,
    // Its `extends` is relative to where it was.
    filter: (file) => !file.endsWith("tsconfig.json"),
  });
  const other: typeof import("../src") = await import(
    join(dir, "src/index.ts")
  );
  expect(other.schedule).not.toBe(schedule);
  const file = join(folder, "two.db");
  leftBy021(file);
  const app = appOn(file, (service) => {
    const run = () => Effect.void;
    schedule(service, { name: "report", every: "1h", run });
    other.schedule(service, { name: "second", every: "1h", run });
  });
  try {
    expect(await app.events!.schedules!.drain()).toBe(2);
    expect(
      (await app.events!.schedules!.list()).map(({ name }) => name),
    ).toEqual(["report", "second"]);
  } finally {
    await app.stop();
  }
});

it("runs the schedule of a service that another copy of core made", async () => {
  const src = join(dir, "core-src");
  cpSync(join(import.meta.dir, "../../core/src"), src, {
    recursive: true,
    filter: (file) => !file.endsWith("tsconfig.json"),
  });
  const other: typeof Brick = await import(join(src, "index.ts"));
  expect(other.Service).not.toBe(Brick.Service);
  const database = Brick.Database("jobs", {
    sqlite: join(folder, "foreign.db"),
    tables: { schedules: scheduleTable("sqlite") },
  });
  leftBy021(join(folder, "foreign.db"));
  const service = other.Service("jobs", { database });
  const slots: string[] = [];
  schedule(service, {
    name: "report",
    every: "1h",
    run: ({ slot }) => Effect.sync(() => void slots.push(slot)),
  });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const app = Brick.App({ services: [service], ...silent, ...manual });
  try {
    expect(warn.mock.calls.join()).toContain("Two copies of @brickkit/core");
    expect(await app.events!.schedules!.drain()).toBe(1);
    expect(slots).toEqual(["2026-01-01T00:00:00.000Z"]);
  } finally {
    warn.mockRestore();
    await app.stop();
  }
});

it("says that a value that is no service cannot have a schedule", () => {
  expect(() =>
    schedule({ name: "orders" } as any, {
      name: "report",
      every: "1h",
      run: () => Effect.void,
    }),
  ).toThrow(
    'Brick: the schedule "report" cannot be declared: what it was given is not a service of this release of @brickkit/core.',
  );
});

describe("the old call", () => {
  it("says which package has it now", () => {
    const service = Brick.Service("orders") as any;
    expect(() => service.schedule({ name: "a" })).toThrow(
      'Service "orders": `service.schedule` is gone. Install @brickkit/schedules (`bun add @brickkit/schedules`), and declare it with `schedule(service, { name, cron, run })`.',
    );
  });
});
