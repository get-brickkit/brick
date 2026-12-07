import { describe, expect, it } from "bun:test";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runCli, tempProject } from "./helpers";

const GOLDEN = resolve(import.meta.dir, "fixtures/cli-golden.json");
const ENTRY_PATH = join(import.meta.dir, "fixtures/client-app.ts");
const entry = "<entry>";
const pkg = await Bun.file(resolve(import.meta.dir, "../package.json")).json();

const COMMANDS = [
  ["dev"],
  ["start"],
  ["build"],
  ["worker"],
  ["schedules"],
  ["events"],
  ["gen"],
  ["gen", "openapi"],
  ["gen", "client"],
  ["gen", "manifest"],
  ["db"],
  ["db", "generate"],
  ["db", "migrate"],
  ["db", "push"],
  ["lint"],
  ["info"],
  ["services"],
  ["add"],
];

const CASES: string[][] = [
  ["--help"],
  ["-h"],
  ["--version"],
  ["-V"],
  ["help"],
  ...COMMANDS.flatMap((path) => [
    [...path, "--help"],
    [...path, "-h"],
  ]),
  ["help", "dev"],
  ["help", "gen"],
  ["help", "gen", "client"],
  ["help", "db"],
  ["help", "add"],
  ["help", "nope"],
  ["gen", "help"],
  ["foo"],
  ["foo", "--help"],
  ["--wat"],
  ["-x"],
  ["dev", "--wat"],
  ["dev", "--prot", "5000"],
  ["dev", "-p", "5000"],
  ["build", "--wat"],
  ["start", "--wat"],
  ["worker", "--wat"],
  ["schedules", "--wat"],
  ["events", "--wat"],
  ["lint", "--wat"],
  ["info", "--wat"],
  ["gen", "client", entry, "--wat"],
  ["gen", "openapi", entry, "--wat"],
  ["gen", "manifest", "--wat"],
  ["db", "generate", "--wat"],
  ["db", "push", "--force", "--wat"],
  ["dev", entry, "--port"],
  ["dev", entry, "--port", "abc"],
  ["dev", entry, "--port=abc"],
  ["dev", entry, "--port", "0"],
  ["dev", entry, "--port", "65536"],
  ["dev", entry, "--port", ""],
  ["dev", entry, "--port", "-1"],
  ["start", entry, "--port", "abc"],
  ["start", entry, "--role", "web"],
  ["build", entry, "--port", "abc"],
  ["dev", entry, "--dashboard-port", "abc"],
  ["dev", entry, "--dashboard-port"],
  ["dev", entry, "--history-days", "x"],
  ["dev", entry, "--history-days", "-3"],
  ["dev", entry, "--history-days", "1.5"],
  ["dev", entry, "--history-days"],
  ["dev", entry, "--no-dashboard", "--history-days", "3"],
  ["dev", entry, "--client"],
  ["dev", entry, "--frontend", "x"],
  ["dev", entry, "extra"],
  ["start", entry, "extra"],
  ["info", entry, "extra"],
  ["gen", "manifest", "extra"],
  ["build"],
  ["worker"],
  ["schedules"],
  ["events"],
  ["info"],
  ["services"],
  ["lint", "--config"],
  ["gen", "openapi"],
  ["gen", "client"],
  ["db", "generate"],
  ["db", "migrate"],
  ["db", "push"],
  ["db", "foo"],
  ["gen"],
  ["gen", "foo"],
  ["gen", "foo", "bar"],
  ["build", entry, "--prefix", "/api"],
  ["build", entry, "--no-request-logging"],
  ["build", entry, "--outdir", "--x"],
  ["build", entry, "--outdir"],
  ["gen", "client", entry, "--output", "--wat"],
  ["gen", "openapi", entry, "--output", "--wat"],
  ["gen", "openapi", entry, "--output"],
  ["--config"],
  ["--config", "nope.ts", "info", entry],
  ["info", entry, "--config", "nope.ts"],
  ["schedules", entry, "--run"],
  ["events", entry, "--retry"],
  ["db"],
  ["db", "help"],
  ["db", "help", "push"],
  ["-v"],
  ["dev", "--wat", "--help"],
  ["dev", "--help", "--wat"],
  ["start", entry, "--dashboard-extension"],
  ["gen", "client", entry, "extra"],
  ["gen", "openapi", entry, "--output", "x.json", "more"],
  ["--config", "nope.ts", "--help"],
  ["info", "--config", "nope.ts", "-h"],
];

const label = (args: string[]) => args.join(" ") || "(none)";

function normalize(text: string, root: string): string {
  return text
    .replaceAll(root, "<root>")
    .replaceAll(import.meta.dir, "<test>")
    .replaceAll(pkg.version, "<version>");
}

describe("brick CLI golden output", () => {
  it("prints the same help, errors and exit codes", async () => {
    const root = await tempProject("cli-golden");
    try {
      const actual: Record<string, unknown> = {};
      for (let i = 0; i < CASES.length; i += 8) {
        const chunk = CASES.slice(i, i + 8);
        const results = await Promise.all(
          chunk.map((args) =>
            runCli(
              args.map((arg) => (arg === entry ? ENTRY_PATH : arg)),
              { cwd: root },
            ),
          ),
        );
        chunk.forEach((args, j) => {
          const { code, stdout, stderr } = results[j]!;
          actual[label(args)] = {
            code,
            stdout: normalize(stdout, root),
            stderr: normalize(stderr, root),
          };
        });
      }
      if (process.env.UPDATE_GOLDEN) {
        const target =
          process.env.UPDATE_GOLDEN === "1"
            ? GOLDEN
            : process.env.UPDATE_GOLDEN!;
        await Bun.write(target, `${JSON.stringify(actual, null, 2)}\n`);
        return;
      }
      const golden = await Bun.file(GOLDEN).json();
      expect(Object.keys(actual)).toEqual(Object.keys(golden));
      for (const key of Object.keys(golden)) {
        expect({ key, ...(actual[key] as object) }).toEqual({
          key,
          ...golden[key],
        });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});
