import { expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { freePort, tempProject, waitFor } from "./helpers";

async function waitForValue(url: string, value: string) {
  let last = "no response";
  await waitFor(async () => {
    try {
      const response = await fetch(url, {
        method: "POST",
        body: "{}",
        headers: { "content-type": "application/json" },
      });
      last = `${response.status} ${await response.text()}`;
    } catch {}
    return last === `200 {"v":"${value}"}`;
  }, 8000).catch(() => {
    throw new Error(`Expected ${value}; last response: ${last}`);
  });
}

test.each(["src", "dist"])(
  "brick dev reloads dependency services (CLI from %s; dist needs a build)",
  async (cliDirectory) => {
    const directory = await tempProject("dev-reload");
    const port = freePort();
    const service = (value: string) => `import { Effect } from "effect";
import { defineService } from "@brickkit/effect";
export const svc = defineService("rt");
svc.action({ name: "hi", execute: () => Effect.succeed({ v: "${value}" }) });`;
    await writeFile(join(directory, "svc.ts"), service("ONE"));
    await writeFile(
      join(directory, "main.ts"),
      `import { brick } from "@brickkit/effect";
import { svc } from "./svc";
export default brick({ services: [svc], prefix: "/custom", requestLogging: false });`,
    );
    const child = Bun.spawn(
      [
        process.execPath,
        resolve(
          import.meta.dir,
          `../${cliDirectory}/bin.${cliDirectory === "src" ? "ts" : "js"}`,
        ),
        "dev",
        "main.ts",
        "--no-dashboard",
        "--port",
        String(port),
      ],
      { cwd: directory, stdout: "ignore", stderr: "inherit" },
    );
    try {
      const url = `http://localhost:${port}/custom/rt/hi`;
      await waitForValue(url, "ONE");
      await writeFile(join(directory, "svc.ts"), service("TWO"));
      await waitForValue(url, "TWO");
      await writeFile(join(directory, "svc.ts"), service("THREE"));
      await waitForValue(url, "THREE");
      expect(child.exitCode).toBeNull();
    } finally {
      child.kill();
      await child.exited;
      await rm(directory, { recursive: true, force: true });
    }
  },
  25000,
);
