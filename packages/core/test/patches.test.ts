import { Database } from "bun:sqlite";
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { Effect, ManagedRuntime } from "effect";
import * as Brick from "../src";
import { patchFixture, patchSuite } from "./patches-suite";

patchSuite("sqlite", () => patchFixture("sqlite"), []);

describe("patches on sqlite, while another process runs them", () => {
  const dir = mkdtempSync(join(tmpdir(), "brick-patches-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("waits past the busy timeout, then skips the patch the other recorded", async () => {
    const file = join(dir, "app.db");
    const database = Brick.Database("main", { sqlite: file, tables: {} });
    const runtime = ManagedRuntime.make(database.layer);
    const other = new Database(file);
    try {
      await runtime.runPromise(Brick.runPatches(database, []));
      // The driver's 5 seconds would make the test slow.
      await runtime.runPromise(
        Effect.flatMap(database.Database, (db) =>
          db.run(sql`PRAGMA busy_timeout = 10`),
        ),
      );
      other.run("BEGIN IMMEDIATE");
      other.run(
        "INSERT INTO brick_patches (name, applied_at, duration_ms) VALUES ('shared', 0, 0)",
      );
      const ran: string[] = [];
      const patch = (name: string) =>
        Brick.Patch({ name, run: () => Effect.sync(() => ran.push(name)) });
      const waiting = runtime.runPromise(
        Brick.runPatches(database, [patch("shared"), patch("after")]),
      );
      // Settled here, so a failure while the lock is held is not unhandled.
      const result = waiting.catch((error: Error) => error.message);
      await Bun.sleep(100);
      expect(ran).toEqual([]);
      other.run("COMMIT");
      expect(await result).toEqual(["after"]);
      expect(ran).toEqual(["after"]);
    } finally {
      other.close();
      await runtime.dispose();
    }
  });

  it("does not repeat a patch that fails on a lock of its own", async () => {
    const f = await patchFixture("sqlite");
    let runs = 0;
    const busy = Brick.Patch({
      name: "busy",
      run: () =>
        Effect.suspend(() => {
          runs++;
          return Effect.fail({ reason: { _tag: "LockTimeoutError" } });
        }),
    });
    await f.run(Effect.flip(Brick.runPatches(f.database, [busy])));
    expect(runs).toBe(1);
    await f.runtime.dispose();
  });
});
