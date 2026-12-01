import { describe, expect, it } from "bun:test";
import { defineDatabase } from "../src";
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
});
