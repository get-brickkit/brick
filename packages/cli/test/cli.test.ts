import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { join } from "node:path";
import { freePort, runCli, tempProject } from "./helpers";

setDefaultTimeout(60_000); // The tests start processes.

const entry = join(import.meta.dir, "fixtures/client-app.ts");

const run = (
  cwd: string,
  args: string[],
  env?: Record<string, string | undefined>,
) => runCli(args, { cwd, env });

describe("brick CLI", () => {
  // Help, bad flags and missing arguments: cli-golden.test.ts compares their output in full.

  it("validates PORT env: rejects PORT=0 and non-numeric env", async () => {
    const root = await tempProject("cli-test");
    const zero = await run(root, ["dev"], { PORT: "0" });
    expect(zero.code).toBe(1);
    expect(zero.stderr).toContain("Invalid port");
    const bad = await run(root, ["dev"], { PORT: "not-a-port" });
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("Invalid port");
  });

  it("prints the whole cause of an error that stops the app at start", async () => {
    const root = await tempProject("cli-test");
    const result = await run(root, [
      "start",
      join(import.meta.dir, "fixtures/startup-query-fails.ts"),
      "--port",
      String(freePort()),
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "Fatal error: EffectDrizzleQueryError: Failed query: select * from missing_table",
    );
    // The database's own reason, two causes down.
    expect(result.stderr).toContain("no such table: missing_table");
    expect(result.stderr).not.toContain("[Object");
  });

  it("keeps services alias working like info", async () => {
    const root = await tempProject("cli-test");
    const result = await run(root, ["services", entry]);
    expect(result.code).toBe(0);
    const arch = JSON.parse(result.stdout);
    expect(arch.version).toBe("1.0.0");
    expect(arch.services.length).toBeGreaterThan(0);
  });
});
