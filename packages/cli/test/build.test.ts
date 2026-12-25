import { expect, it } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { cp, mkdir, readdir, rename, rm, symlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { missingDriversThrow, sqliteOutside } from "../src/optional-drivers";
import {
  capture,
  freePort,
  runCli,
  tempDir,
  tempProject,
  waitFor,
  waitForOutput,
} from "./helpers";

const root = resolve(import.meta.dir, "../../..");
const EXTENSION = join(
  import.meta.dir,
  "fixtures/dashboard-extension/index.ts",
);

/** The repo's core and CLI as installed packages of the app in `dir`. */
async function linkPackages(dir: string) {
  await mkdir(join(dir, "node_modules/@brickkit"), { recursive: true });
  for (const name of ["core", "cli"])
    await symlink(
      join(root, "packages", name),
      join(dir, "node_modules/@brickkit", name),
    );
}

it("rejects an entry that exports no app", async () => {
  await mkdir(join(root, ".brick"), { recursive: true });
  const dir = tempDir("invalid-app", join(root, ".brick"));
  const entry = join(dir, "app.ts");
  await Bun.write(entry, "export default {};");
  const { code, stderr } = await runCli(
    ["build", entry, "--outdir", join(dir, "dist")],
    { cwd: root },
  );
  expect(code).toBe(1);
  expect(stderr).toContain(
    "must export an app made with Brick.App(), as its default export or as `app`",
  );
  expect(await Bun.file(join(dir, "dist/server.js")).exists()).toBe(false);
});

it("a built server serves the monitoring dashboard its app asks for, as brick start does", async () => {
  const dir = tempDir("brick-dashboard-build");
  let server: ReturnType<typeof Bun.spawn> | undefined;
  try {
    // The built server imports the dashboard from @brickkit/cli at run time.
    await linkPackages(dir);
    const dashboardPort = freePort();
    const appPort = freePort();
    await Bun.write(
      join(dir, "app.ts"),
      `import * as Brick from "@brickkit/core";
export const app = Brick.App({ services: [], dashboard: { port: ${dashboardPort}, auth: { token: "0123456789abcdef-secret" } } });
`,
    );
    const { code, stderr } = await runCli(
      // The entry resolves the extension folder at start-up.
      ["build", "app.ts", "--dashboard-extension", EXTENSION],
      { cwd: dir },
    );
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
  }
}, 30000);

it("a built server in the worker role starts its work and serves no HTTP, instead of crashing", async () => {
  const dir = tempDir("brick-worker-build");
  let server: ReturnType<typeof Bun.spawn> | undefined;
  try {
    await linkPackages(dir);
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
    const { code, stderr } = await runCli(["build", "app.ts"], { cwd: dir });
    expect(stderr).toBe("");
    expect(code).toBe(0);
    server = Bun.spawn([process.execPath, "dist/brick/server.js"], {
      cwd: dir,
      env: { ...process.env, BRICK_ROLE: "worker", PORT: String(freePort()) },
      stdout: "pipe",
      stderr: "pipe",
    });
    const { read, finished } = capture(server);
    await waitForOutput(read, "serving no HTTP");
    await waitForOutput(read, "worker tick");
    // Still running: it did not die reading the port of a server it never opened.
    expect(server.exitCode).toBeNull();
    server.kill();
    await server.exited;
    await finished;
    expect(read()).not.toContain("TypeError");
  } finally {
    server?.kill();
    await server?.exited;
  }
}, 30000);

it("brick build --compile makes one executable that holds Bun, the app and its dashboard", async () => {
  const dir = tempDir("brick-compile");
  const elsewhere = tempDir("brick-compiled");
  let server: ReturnType<typeof Bun.spawn> | undefined;
  try {
    await linkPackages(dir);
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
    const { code, stderr } = await runCli(
      ["build", "app.ts", "--compile", "--dashboard-extension", EXTENSION],
      { cwd: dir },
    );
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
  }
}, 180_000); // Bun compiles for up to a minute on a slow CI runner.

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
}, 180_000); // Bun compiles for up to a minute on a slow CI runner.

it("a compiled app leaves out what it does not use, and as one bundle runs its worker and has its types checked", async () => {
  const dir = await tempProject("compile-features");
  const build = (config: string) =>
    Bun.write(
      join(dir, "brick.config.ts"),
      `export default { entry: "app.ts", build: { compile: true, ${config} } };`,
    ).then(() => runCli(["build"], { cwd: dir }));
  const run = async (use: string) => {
    const server = Bun.spawn([join(dir, "dist/brick/server")], {
      cwd: dir,
      env: { PATH: "/usr/bin:/bin", PORT: String(freePort()), USE: use },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([
      new Response(server.stdout).text(),
      new Response(server.stderr).text(),
      server.exited,
    ]);
    return out + err;
  };
  try {
    await Bun.write(
      join(dir, "worker.ts"),
      `addEventListener("message", (e: MessageEvent<number>) => postMessage(e.data * 2));`,
    );
    const app = `import * as Brick from "@brickkit/core";
if (process.env.USE === "worker") {
  const worker = new Worker(new URL("./worker.ts", import.meta.url));
  worker.onmessage = (e: MessageEvent<number>) => { console.log("worker says", e.data); process.exit(0); };
  worker.postMessage(21);
  await new Promise(() => {});
}
if (process.env.USE === "files") {
  Brick.Files("receipts");
  console.log("has files");
  process.exit(0);
}
export default Brick.App({ services: [] });
`;
    await Bun.write(join(dir, "app.ts"), app);
    expect((await build("bundle: true")).code).toBe(0);
    expect(await readdir(join(dir, "dist/brick"))).toContain("server.js.map");
    expect(await run("worker")).toContain("worker says 42");
    expect(await run("files")).toContain(
      "this executable was built without files",
    );
    // The same without the bundle, and with the feature kept.
    expect((await build("")).code).toBe(0);
    expect(await run("files")).toContain(
      "this executable was built without files",
    );
    expect((await build(`trim: { allow: ["brick:files"] }`)).code).toBe(0);
    expect(await run("files")).toContain("has files");

    await Bun.write(join(dir, "logo.png"), "a picture");
    await Bun.write(
      join(dir, "app.ts"),
      `// @ts-ignore\nimport logo from "./logo.png";\nconsole.log(logo);\n${app}`,
    );
    const asset = await build("bundle: true");
    expect(asset.code).toBe(1);
    expect(asset.stderr).toContain("cannot put a file that the app imports");
    await Bun.write(join(dir, "app.ts"), app);

    const unknown = await build(`trim: { allow: ["brick:file"] }`);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('"brick:file", which is no part of Brick');

    await Bun.write(join(dir, "app.ts"), `${app}const n: number = "text";\n`);
    const refused = await build("bundle: true");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("TS2322");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 120000);

it("leaves out drizzle's SQLite dialect for Brick alone, not for an app's own packages/core", async () => {
  const dir = tempDir("brick-own-core");
  const bundled = async (name: string) => {
    await Bun.write(
      join(dir, "packages/core/package.json"),
      `{
        // Bun accepts a comment here.
        "name": "${name}",
      }`,
    );
    const result = await Bun.build({
      entrypoints: [join(dir, "packages/core/src/tables.js")],
      target: "bun",
      plugins: [sqliteOutside],
    });
    return result.outputs[0]!.text();
  };
  await Bun.write(
    join(dir, "packages/core/src/tables.js"),
    `import { sqliteTable } from "drizzle-orm/sqlite-core"; console.log(sqliteTable);`,
  );
  await Bun.write(
    join(dir, "node_modules/drizzle-orm/sqlite-core.js"),
    `export const sqliteTable = "the real one";`,
  );
  await Bun.write(
    join(dir, "node_modules/drizzle-orm/package.json"),
    `{"name":"drizzle-orm","exports":{"./sqlite-core":"./sqlite-core.js"}}`,
  );
  expect(await bundled("@acme/core")).toContain("the real one");
  expect(await bundled("@brickkit/core")).toContain("Cannot find package");
});

it("bundles all of core for an app without the SQLite driver, and it loads", async () => {
  const dir = tempDir("brick-no-sqlite");
  const core = join(root, "packages/core");
  const app = join(dir, "node_modules/@brickkit/core");
  await cp(join(core, "dist"), join(app, "dist"), { recursive: true });
  const manifest = await Bun.file(join(core, "package.json")).json();
  await Bun.write(join(app, "package.json"), JSON.stringify(manifest));
  const { dependencies, peerDependencies } = manifest;
  for (const name of Object.keys({ ...dependencies, ...peerDependencies })) {
    if (name === "@effect/sql-sqlite-bun") continue;
    const found = [core, root]
      .map((from) => join(from, "node_modules", name))
      .find((path) => existsSync(path));
    if (!found) continue;
    await mkdir(join(dir, "node_modules", dirname(name)), { recursive: true });
    await symlink(realpathSync(found), join(dir, "node_modules", name));
  }
  await Bun.write(
    join(dir, "entry.js"),
    `import * as Brick from "@brickkit/core"; console.log(typeof { ...Brick }.App);`,
  );
  // A name that the stub does not have fails here, or when the bundle loads.
  await Bun.build({
    entrypoints: [join(dir, "entry.js")],
    outdir: join(dir, "out"),
    target: "bun",
    plugins: [missingDriversThrow, sqliteOutside],
  });
  const bundle = await Bun.file(join(dir, "out/entry.js")).text();
  expect(bundle).toContain("Cannot find package '@effect/sql-sqlite-bun'");
  const ran = Bun.spawnSync(["bun", join(dir, "out/entry.js")]);
  expect(ran.stderr.toString()).toBe("");
  expect(ran.stdout.toString()).toBe("function\n");
});

it("a compiled app throws for a database driver that is not installed, and only when it asks for it", async () => {
  const dir = tempDir("brick-no-driver");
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
});
