import { expect, it } from "bun:test";
import { mkdtemp, mkdir, readdir, rename, rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { missingDriversThrow } from "../src/optional-drivers";
import { freePort, runCli, tempProject, waitFor } from "./helpers";

it("rejects an entry that exports no app", async () => {
  const root = resolve(import.meta.dir, "../../..");
  await mkdir(join(root, ".brick"), { recursive: true });
  const dir = await mkdtemp(join(root, ".brick/invalid-app-"));
  try {
    const entry = join(dir, "app.ts");
    await Bun.write(entry, "export default {};");
    const build = Bun.spawn(
      [
        process.execPath,
        join(root, "packages/cli/src/bin.ts"),
        "build",
        entry,
        "--outdir",
        join(dir, "dist"),
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    const [code, stderr] = await Promise.all([
      build.exited,
      new Response(build.stderr).text(),
    ]);
    expect(code).toBe(1);
    expect(stderr).toContain(
      "must export an app made with Brick.App(), as its default export or as `app`",
    );
    expect(await Bun.file(join(dir, "dist/server.js")).exists()).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("a built server serves the monitoring dashboard its app asks for, as brick start does", async () => {
  const root = resolve(import.meta.dir, "../../..");
  const dir = await mkdtemp(join(tmpdir(), "brick-dashboard-build-"));
  let server: ReturnType<typeof Bun.spawn> | undefined;
  try {
    // The built server imports the dashboard from @brickkit/cli at run time.
    await mkdir(join(dir, "node_modules/@brickkit"), { recursive: true });
    for (const name of ["core", "cli"])
      await symlink(
        join(root, "packages", name),
        join(dir, "node_modules/@brickkit", name),
      );
    const dashboardPort = freePort();
    const appPort = freePort();
    await Bun.write(
      join(dir, "app.ts"),
      `import * as Brick from "@brickkit/core";
export const app = Brick.App({ services: [], dashboard: { port: ${dashboardPort}, auth: { token: "0123456789abcdef-secret" } } });
`,
    );
    const build = Bun.spawn(
      [
        process.execPath,
        join(root, "packages/cli/src/bin.ts"),
        "build",
        "app.ts",
        // The entry resolves the extension folder at start-up.
        "--dashboard-extension",
        join(root, "packages/cli/test/fixtures/dashboard-extension/index.ts"),
      ],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    const [code, stderr] = await Promise.all([
      build.exited,
      new Response(build.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    server = Bun.spawn([process.execPath, "dist/brick/server.js"], {
      cwd: dir,
      env: { ...process.env, PORT: String(appPort) },
      stdout: "pipe",
      stderr: "pipe",
    });
    let health: Response | undefined;
    await waitFor(
      async () =>
        (health = await fetch(
          `http://127.0.0.1:${dashboardPort}/_health`,
        ).catch(() => undefined)),
    );
    expect(health?.status).toBe(200);
  } finally {
    server?.kill();
    await server?.exited;
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

it("a built server in the worker role starts its work and serves no HTTP, instead of crashing", async () => {
  const root = resolve(import.meta.dir, "../../..");
  const dir = await mkdtemp(join(tmpdir(), "brick-worker-build-"));
  let server: ReturnType<typeof Bun.spawn> | undefined;
  try {
    await mkdir(join(dir, "node_modules/@brickkit"), { recursive: true });
    for (const name of ["core", "cli"])
      await symlink(
        join(root, "packages", name),
        join(dir, "node_modules/@brickkit", name),
      );
    await symlink(
      join(root, "packages/core/node_modules/effect"),
      join(dir, "node_modules/effect"),
    );
    await Bun.write(
      join(dir, "app.ts"),
      `import { Effect } from "effect";
import * as Brick from "@brickkit/core";
export default Brick.App({
  services: [],
  layer: Brick.background("tick", Effect.sync(() => console.log("worker tick")), { every: "50 millis" }),
});
`,
    );
    const build = Bun.spawn(
      [
        process.execPath,
        join(root, "packages/cli/src/bin.ts"),
        "build",
        "app.ts",
      ],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    const [code, stderr] = await Promise.all([
      build.exited,
      new Response(build.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    server = Bun.spawn([process.execPath, "dist/brick/server.js"], {
      cwd: dir,
      env: { ...process.env, BRICK_ROLE: "worker", PORT: String(freePort()) },
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = new Response(server.stdout).text();
    const err = new Response(server.stderr).text();
    await Bun.sleep(1500);
    // Still running: it did not die reading the port of a server it never opened.
    expect(server.exitCode).toBeNull();
    server.kill();
    await server.exited;
    const text = await out;
    expect(await err).not.toContain("TypeError");
    expect(text).toContain("worker tick");
    expect(text).toContain("serving no HTTP");
  } finally {
    server?.kill();
    await server?.exited;
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

it("brick build --compile makes one executable that holds Bun, the app and its dashboard", async () => {
  const root = resolve(import.meta.dir, "../../..");
  const dir = await mkdtemp(join(tmpdir(), "brick-compile-"));
  const elsewhere = await mkdtemp(join(tmpdir(), "brick-compiled-"));
  let server: ReturnType<typeof Bun.spawn> | undefined;
  try {
    await mkdir(join(dir, "node_modules/@brickkit"), { recursive: true });
    for (const name of ["core", "cli"])
      await symlink(
        join(root, "packages", name),
        join(dir, "node_modules/@brickkit", name),
      );
    const dashboardPort = freePort();
    const appPort = freePort();
    await Bun.write(
      join(dir, "app.ts"),
      `import * as Brick from "@brickkit/core";
let evaluates = true;
try { new Function("return 1")(); } catch { evaluates = false; }
console.log(JSON.stringify({ env: process.env.NODE_ENV, dotenv: process.env.FROM_DOTENV, evaluates }));
export const app = Brick.App({ services: [], dashboard: { port: ${dashboardPort}, auth: { token: "0123456789abcdef-secret" } } });
`,
    );
    const build = Bun.spawn(
      [
        process.execPath,
        join(root, "packages/cli/src/bin.ts"),
        "build",
        "app.ts",
        "--compile",
        "--dashboard-extension",
        join(root, "packages/cli/test/fixtures/dashboard-extension/index.ts"),
      ],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    const [code, stderr] = await Promise.all([
      build.exited,
      new Response(build.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect((await readdir(join(dir, "dist/brick"))).sort()).toEqual([
      "brick-ir.json",
      "dashboard",
      "server",
    ]);

    // Alone in a folder, with no bun on the PATH: it can only use what it holds.
    await rename(join(dir, "dist/brick/server"), join(elsewhere, "server"));
    await Bun.write(join(elsewhere, ".env"), "FROM_DOTENV=yes");
    await rm(dir, { recursive: true, force: true });
    server = Bun.spawn([join(elsewhere, "server")], {
      cwd: elsewhere,
      env: {
        PATH: "/usr/bin:/bin",
        PORT: String(appPort),
        NODE_ENV: "staging",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = new Response(server.stdout as ReadableStream).text();
    let health: Response | undefined;
    await waitFor(
      async () =>
        (health = await fetch(`http://127.0.0.1:${appPort}/_health`).catch(
          () => undefined,
        )),
    );
    expect(health?.status).toBe(200);
    const page = (path: string) =>
      fetch(`http://127.0.0.1:${dashboardPort}${path}`, {
        headers: { authorization: "Bearer 0123456789abcdef-secret" },
      });
    expect((await page("/assets/app.js")).status).toBe(200);
    expect(await (await page("/assets/extension.js")).text()).toContain(
      "@brickkit/cli/dashboard",
    );
    server.kill();
    expect(await server.exited).toBe(0);
    // The environment is read when it runs, as `bun server.js` reads it.
    expect(await out).toContain(
      JSON.stringify({ env: "staging", dotenv: "yes", evaluates: false }),
    );
  } finally {
    server?.kill();
    await server?.exited;
    await rm(dir, { recursive: true, force: true });
    await rm(elsewhere, { recursive: true, force: true });
  }
}, 60000);

it("--compile and --no-compile win over build.compile in the config", async () => {
  const dir = await tempProject("compile-flag");
  const built = async (compile: boolean, ...flags: string[]) => {
    const name = `${compile}${flags.join("")}`;
    await Bun.write(
      join(dir, `${name}.config.ts`),
      `export default { build: { compile: ${compile}, outdir: "${name}" } };`,
    );
    const { code, stderr } = await runCli(
      ["build", "app.ts", "--config", `${name}.config.ts`, ...flags],
      { cwd: dir },
    );
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    return (await readdir(join(dir, name))).filter((file) =>
      file.startsWith("server"),
    );
  };
  try {
    await Bun.write(
      join(dir, "app.ts"),
      `import * as Brick from "@brickkit/core";
export default Brick.App({ services: [] });
`,
    );
    expect(await built(true)).toEqual(["server"]);
    expect((await built(true, "--no-compile")).sort()).toEqual([
      "server.js",
      "server.js.map",
    ]);
    expect(await built(false, "--compile")).toEqual(["server"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);

it("a compiled app throws for a database driver that is not installed, and only when it asks for it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "brick-no-driver-"));
  try {
    await Bun.write(
      join(dir, "entry.js"),
      `export const load = () => import("@effect/sql-pg/PgClient");`,
    );
    await Bun.build({
      entrypoints: [join(dir, "entry.js")],
      outdir: join(dir, "out"),
      target: "bun",
      plugins: [missingDriversThrow],
    });
    const { load } = await import(join(dir, "out/entry.js"));
    await expect(load()).rejects.toThrow(
      "Cannot find package '@effect/sql-pg/PgClient'",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
