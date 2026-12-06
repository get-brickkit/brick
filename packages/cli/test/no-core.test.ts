import { afterEach, describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  CLI,
  capture,
  freePort,
  runCli,
  tempProject,
  waitFor,
} from "./helpers";

// `@brickkit/core`'s entry imports `relations` from drizzle-orm, which a
// drizzle 1.0 tree does not have, so an Effect app there cannot load core. The
// CLI runs Effect apps only and never loads core's root.
const fixture = join(import.meta.dir, "fixtures/effect-app.ts");
const preload = join(import.meta.dir, "fixtures/no-core-preload.ts");
// Bun reads its options from this in every process it starts, `brick dev`'s worker included.
const withoutCore = { BUN_OPTIONS: `--preload=${preload}` };

describe("the CLI's source", () => {
  it("imports only @brickkit/core/client and @brickkit/effect of the framework", () => {
    const sources = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? sources(join(dir, entry.name))
          : entry.name.endsWith(".ts")
            ? [join(dir, entry.name)]
            : [],
      );
    const specifier = /\b(?:from|import)\s*\(?\s*"(@brickkit\/[^"]+)"/g;
    const offenders = sources(join(import.meta.dir, "../src")).flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(specifier)]
        .map((match) => match[1]!)
        .filter(
          (name) =>
            /^@brickkit\/(?:core|crud)(?:\/|$)/.test(name) &&
            name !== "@brickkit/core/client",
        )
        .map((name) => `${file}: ${name}`),
    );
    expect(offenders).toEqual([]);
  });
});

const roots: string[] = [];
const children: ReturnType<typeof Bun.spawn>[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill();
    await child.exited;
  }
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

const spawn = (args: string[], cwd?: string) => {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    cwd,
    env: { ...process.env, ...withoutCore },
    stdout: "pipe",
    stderr: "pipe",
  });
  children.push(child);
  return capture(child);
};

const up = async (port: number) => {
  try {
    return (await fetch(`http://localhost:${port}/_health`)).ok;
  } catch {
    return false;
  }
};

describe("an Effect app where @brickkit/core cannot load", () => {
  it("reads its architecture, openapi document and client contract", async () => {
    const root = await tempProject("no-core");
    roots.push(root);
    const contract = join(root, "contract.ts");
    await Bun.write(
      join(root, "src/app.ts"),
      `import { brick } from "@brickkit/effect";\nexport default brick({ services: [], requestLogging: false });\n`,
    );
    for (const args of [
      ["info", fixture],
      ["gen", "openapi", fixture],
      ["gen", "client", fixture, "--output", contract],
      ["lint"],
    ]) {
      const { code, stderr } = await runCli(args, {
        cwd: root,
        env: withoutCore,
      });
      expect({ args, stderr, code }).toMatchObject({ code: 0 });
      expect(stderr).not.toContain("loaded for an Effect app");
    }
    expect(await Bun.file(contract).text()).toContain("hello");
  }, 60_000);

  it("brick build bundles it, and the built server serves", async () => {
    const root = await tempProject("no-core-build");
    roots.push(root);
    const outdir = join(root, "dist");
    const built = await runCli(["build", fixture, "--outdir", outdir], {
      cwd: root,
      env: withoutCore,
    });
    expect({ stderr: built.stderr, code: built.code }).toEqual({
      stderr: "",
      code: 0,
    });
    const port = freePort();
    const server = Bun.spawn([process.execPath, join(outdir, "server.js")], {
      cwd: root,
      env: { ...process.env, ...withoutCore, PORT: String(port) },
      stdout: "pipe",
      stderr: "pipe",
    });
    children.push(server);
    await waitFor(() => up(port), 15_000, "the built server");
  }, 60_000);

  it("brick start serves it with its dashboard", async () => {
    const port = freePort();
    const dashboardPort = freePort();
    const token = "0123456789abcdef-secret";
    const child = Bun.spawn(
      [process.execPath, CLI, "start", fixture, "--port", String(port)],
      {
        env: {
          ...process.env,
          ...withoutCore,
          EFFECT_DASHBOARD: `${dashboardPort}:${token}`,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    children.push(child);
    const { read } = capture(child);
    await waitFor(() => up(port), 20_000, "brick start");
    expect(read()).not.toContain("loaded for an Effect app");
    const response = await fetch(
      `http://127.0.0.1:${dashboardPort}/api/state`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(response.status).toBe(200);
  }, 60_000);

  it("brick dev serves it with the dev dashboard", async () => {
    const port = freePort();
    const dashboardPort = freePort();
    const { read } = spawn([
      "dev",
      fixture,
      "--port",
      String(port),
      "--dashboard-port",
      String(dashboardPort),
    ]);
    await waitFor(() => up(port), 20_000, "brick dev");
    await fetch(`http://localhost:${port}/api/hello/greet?name=Dev`);
    const state = async () =>
      (await fetch(`http://127.0.0.1:${dashboardPort}/api/state`)).json();
    await waitFor(async () => (await state()).traces.length >= 1);
    expect(read()).not.toContain("loaded for an Effect app");
  }, 60_000);
});
