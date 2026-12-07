import { Database } from "bun:sqlite";
import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, ManagedRuntime } from "effect";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  defineDatabase,
  definePatch,
  migrateDatabase,
  runPatches,
  syncSchema,
} from "../src";
import { schemaSetup, type Step } from "./fixtures/schema-setup";
import { requireDatabase, unique } from "./postgres";

// Several processes that set up one empty database at once, as an API and a
// worker, or two replicas, do when they start together. Each must succeed, and
// the work must be done once.
const script = join(import.meta.dir, "fixtures/schema-setup.ts");
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/**
 * Sets up one database from several clients at the same moment, and returns
 * the error of each that failed. Postgres clients are pools in this process.
 * SQLite clients are processes: `bun:sqlite` waits for a lock on the thread,
 * so two in one process would wait on each other.
 */
async function together(
  step: Step,
  target: string,
  table: string,
  folder?: string,
): Promise<string[]> {
  if (target.startsWith("postgres")) {
    const clients = Array.from({ length: 4 }, () =>
      schemaSetup(step, target, table, folder),
    );
    try {
      await Promise.all(
        clients.map(({ runtime, database }) =>
          runtime.runPromise(database.Database),
        ),
      );
      const exits = await Promise.all(
        clients.map(({ runtime, setup }) => runtime.runPromiseExit(setup)),
      );
      return exits.flatMap((exit) =>
        exit._tag === "Failure" ? [Cause.pretty(exit.cause)] : [],
      );
    } finally {
      await Promise.all(clients.map(({ runtime }) => runtime.dispose()));
    }
  }
  const children = Array.from({ length: 2 }, () =>
    Bun.spawn(
      [
        process.execPath,
        script,
        step,
        target,
        table,
        ...(folder ? [folder] : []),
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    ),
  );
  // Each process says "ready" once it holds its connection.
  await Promise.all(children.map((child) => child.stdout.getReader().read()));
  for (const child of children) {
    child.stdin.write("go\n");
    await child.stdin.flush();
  }
  const results = await Promise.all(
    children.map(async (child) => ({
      code: await child.exited,
      err: await new Response(child.stderr).text(),
    })),
  );
  return results
    .filter((result) => result.code !== 0)
    .map((result) => result.err);
}

/** A migrations folder whose one migration creates `table` and writes one row. */
function migrations(table: string): string {
  const dir = mkdtempSync(join(tmpdir(), "brick-concurrent-"));
  dirs.push(dir);
  mkdirSync(join(dir, `20260101000000_${table}`));
  writeFileSync(
    join(dir, `20260101000000_${table}`, "migration.sql"),
    `CREATE TABLE "${table}" ("id" text PRIMARY KEY);\n--> statement-breakpoint\nINSERT INTO "${table}" ("id") VALUES ('first');`,
  );
  return dir;
}

describe("concurrent schema setup on SQLite", () => {
  /** An empty SQLite file, and a way to query it. */
  const fresh = () => {
    const dir = mkdtempSync(join(tmpdir(), "brick-concurrent-"));
    dirs.push(dir);
    const file = join(dir, "app.db");
    return {
      file,
      count: (query: string) => {
        const db = new Database(file);
        try {
          return (db.query(query).get() as { n: number }).n;
        } finally {
          db.close();
        }
      },
    };
  };

  it("syncSchema creates the tables once and fails no process", async () => {
    const { file, count } = fresh();
    const table = `t_${unique()}`;
    expect(await together("sync", file, table)).toEqual([]);
    expect(count(`select count(*) as n from "${table}"`)).toBe(0);
  });

  it("migrateDatabase applies each migration once and fails no process", async () => {
    const { file, count } = fresh();
    const table = `t_${unique()}`;
    expect(await together("migrate", file, table, migrations(table))).toEqual(
      [],
    );
    expect(count(`select count(*) as n from "${table}"`)).toBe(1);
    expect(count(`select count(*) as n from "__drizzle_migrations"`)).toBe(1);
  });

  it("starts at once on an up-to-date database while another process holds a long write", async () => {
    const { file } = fresh();
    const name = `t_${unique()}`;
    const table = sqliteTable(name, { id: text("id").primaryKey() });
    const database = defineDatabase({ sqlite: file, tables: { table } });
    const folder = migrations(name);
    const patch = definePatch({ name: "seed", run: () => Effect.void });
    const setup = Effect.all([
      migrateDatabase(database, folder),
      syncSchema(database),
      runPatches(database, [patch]),
    ]);
    const runtime = ManagedRuntime.make(database.layer);
    try {
      await runtime.runPromise(setup);
      // Another process's write that outlasts the 5 second busy timeout.
      const other = new Database(file);
      other.run("BEGIN IMMEDIATE");
      try {
        const started = performance.now();
        expect(await runtime.runPromise(setup)).toEqual([
          undefined,
          undefined,
          [],
        ]);
        expect(performance.now() - started).toBeLessThan(1000);
      } finally {
        other.run("ROLLBACK");
        other.close();
      }
    } finally {
      await runtime.dispose();
    }
  });

  it("runPatches runs each patch once and fails no process", async () => {
    const { file, count } = fresh();
    const table = `t_${unique()}`;
    expect(await together("patches", file, table)).toEqual([]);
    expect(count(`select count(*) as n from "${table}"`)).toBe(1);
    expect(count(`select count(*) as n from "brick_patches"`)).toBe(1);
  });
});

const url = requireDatabase("schema-setup-concurrent");
(url ? describe : describe.skip)("concurrent schema setup on Postgres", () => {
  const made: string[] = [];
  afterAll(async () => {
    const admin = new Bun.SQL(url!);
    for (const name of made)
      await admin.unsafe(`drop database if exists "${name}" with (force)`);
    await admin.close();
  });
  /** A new, empty database on the test server, dropped after the file. */
  const fresh = async () => {
    const name = `brick_setup_${unique()}`;
    const admin = new Bun.SQL(url!);
    await admin.unsafe(`create database "${name}"`);
    await admin.close();
    made.push(name);
    const target = new URL(url!);
    target.pathname = `/${name}`;
    return {
      target: target.toString(),
      count: async (query: string) => {
        const db = new Bun.SQL(target.toString());
        try {
          const [row] = await db.unsafe(query);
          return Number(row.n);
        } finally {
          await db.close();
        }
      },
    };
  };

  it("syncSchema creates the tables once and fails no process", async () => {
    const { target, count } = await fresh();
    const table = `t_${unique()}`;
    expect(await together("sync", target, table)).toEqual([]);
    expect(await count(`select count(*) as n from "${table}"`)).toBe(0);
  });

  it("migrateDatabase applies each migration once and fails no process", async () => {
    const { target, count } = await fresh();
    const table = `t_${unique()}`;
    expect(await together("migrate", target, table, migrations(table))).toEqual(
      [],
    );
    expect(await count(`select count(*) as n from "${table}"`)).toBe(1);
    expect(
      await count(`select count(*) as n from drizzle."__drizzle_migrations"`),
    ).toBe(1);
  });

  it("runPatches runs each patch once and fails no process", async () => {
    const { target, count } = await fresh();
    const table = `t_${unique()}`;
    expect(await together("patches", target, table)).toEqual([]);
    expect(await count(`select count(*) as n from "${table}"`)).toBe(1);
    expect(await count(`select count(*) as n from "brick_patches"`)).toBe(1);
  });
});
