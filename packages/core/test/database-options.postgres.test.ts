import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineDatabase, migrateDatabase } from "../src";
import { requireService } from "./helpers";

const url = requireService("TEST_DATABASE_URL", "Postgres connection options");
const suite = url ? describe : describe.skip;

suite("Postgres connection options", () => {
  it("sets `applicationName` and `statementTimeout` on the connection", async () => {
    const database = defineDatabase({
      engine: "postgres",
      url,
      tables: {},
      applicationName: "brick-core-test",
      statementTimeout: 1500,
      connectTimeout: 10_000,
      idleTimeout: 30_000,
      maxLifetime: 600_000,
      max: 2,
    });
    const client = (database.getDb() as any).$client;
    try {
      const [row] = await client`
        select current_setting('statement_timeout') as timeout,
          (select application_name from pg_stat_activity where pid = pg_backend_pid()) as app`;
      expect(row).toEqual({ timeout: "1500ms", app: "brick-core-test" });
      expect(client.options).toMatchObject({
        idle_timeout: 30,
        max_lifetime: 600,
        connect_timeout: 10,
      });
      expect(
        await client`select pg_sleep(5)`.then(
          () => "finished",
          (error: Error) => error.message,
        ),
      ).toContain("statement timeout");
    } finally {
      await database.close?.();
    }
  });

  it("keeps postgres-js's defaults when none are set", async () => {
    const database = defineDatabase({ engine: "postgres", url, tables: {} });
    const client = (database.getDb() as any).$client;
    try {
      const [row] =
        await client`select current_setting('application_name') as app`;
      expect(row.app).toBe("postgres.js");
    } finally {
      await database.close?.();
    }
  });

  it("takes an infinite or tiny timeout as none or the shortest one, never as an invalid value", async () => {
    const infinite = defineDatabase({
      engine: "postgres",
      url,
      tables: {},
      statementTimeout: Infinity,
      idleTimeout: Infinity,
      maxLifetime: Infinity,
      connectTimeout: Infinity,
      max: 1,
    });
    const tiny = defineDatabase({
      engine: "postgres",
      url,
      tables: {},
      statementTimeout: 0.4,
      max: 1,
    });
    try {
      const client = (infinite.getDb() as any).$client;
      const [row] =
        await client`select current_setting('statement_timeout') as timeout`;
      expect(row.timeout).toBe("0");
      expect(client.options).toMatchObject({
        idle_timeout: 0,
        max_lifetime: 0,
        connect_timeout: 0,
      });
      const short = await (tiny.getDb() as any)
        .$client`select current_setting('statement_timeout') as timeout`.then(
        ([row]: any[]) => row.timeout,
        (error: Error) => error.message,
      );
      // A 1 ms timeout can cancel the probe itself while a new connection warms
      // up; that cancel proves a timeout is set, since "0" never cancels.
      if (short !== "1ms") expect(short).toContain("statement timeout");
    } finally {
      await infinite.close?.();
      await tiny.close?.();
    }
  });

  it("migrates without the app's statement timeout, and leaves it in place for the app", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brick-core-migrations-"));
    try {
      mkdirSync(join(dir, "meta"));
      writeFileSync(
        join(dir, "meta", "_journal.json"),
        JSON.stringify({
          version: "7",
          dialect: "postgresql",
          entries: [
            {
              idx: 0,
              version: "7",
              when: 1700000000000,
              tag: "0000_slow",
              breakpoints: true,
            },
          ],
        }),
      );
      writeFileSync(join(dir, "0000_slow.sql"), "select pg_sleep(2);");
      const database = defineDatabase({
        engine: "postgres",
        url,
        tables: {},
        statementTimeout: 1000,
        max: 1,
      });
      try {
        await migrateDatabase(database, dir);
        const [row] = await (database.getDb() as any)
          .$client`select current_setting('statement_timeout') as timeout`;
        expect(row.timeout).toBe("1s");
      } finally {
        await database.getDb()
          .$client`delete from drizzle."__drizzle_migrations" where created_at = 1700000000000`;
        await database.close?.();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
