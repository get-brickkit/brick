import { afterAll, beforeAll, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CLI } from "./helpers";

const entry = join(import.meta.dir, "fixtures/open-handle-app.ts");
/** Far over what a command takes, so only one that never exits is killed. */
const LIMIT = 30_000;

let root: string;
beforeAll(async () => {
  const parent = join(import.meta.dir, "../.brick");
  await mkdir(parent, { recursive: true });
  root = await mkdtemp(join(parent, "one-shot-"));
  // `brick lint` succeeds only on an app without problems.
  await writeFile(
    join(root, "app.ts"),
    `import * as Brick from "@brickkit/core";
setInterval(() => {}, 1000);
export default Brick.App({ services: [], requestLogging: false });
`,
  );
});
afterAll(() => rm(root, { recursive: true, force: true }));

/** Run `brick` into a pipe whose reader stops for a while after the first bytes. */
async function brick(args: string[]) {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "inherit",
    timeout: LIMIT,
  });
  const decoder = new TextDecoder();
  let stdout = "";
  for await (const chunk of child.stdout) {
    if (!stdout) await Bun.sleep(200);
    stdout += decoder.decode(chunk, { stream: true });
  }
  return { code: await child.exited, stdout };
}

const out = ["--out", "drizzle"];
for (const args of [
  ["lint", "app.ts"],
  ["gen", "client", entry],
  ["db", "generate", ...out, entry],
  ["db", "migrate", ...out, entry],
  ["db", "push", entry],
  ["info", entry],
  ["gen", "openapi", entry],
]) {
  const command = args.slice(
    0,
    args[0] === "lint" || args[0] === "info" ? 1 : 2,
  );
  it(
    `brick ${command.join(" ")} exits with 0 while the app holds a timer`,
    async () => {
      const { code, stdout } = await brick(args);
      expect(code).toBe(0);
      if (!stdout.startsWith("{")) return;
      // The whole document arrived, not only what fits in the pipe.
      expect(stdout.length).toBeGreaterThan(200_000);
      JSON.parse(stdout);
    },
    LIMIT * 2,
  );
}
