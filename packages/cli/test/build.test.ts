import { expect, it } from "bun:test";
import { existsSync, realpathSync, statSync } from "node:fs";
import {
  cp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { missingDriversThrow } from "../src/optional-drivers";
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

/** The repo's core, CLI and schedules as installed packages of the app in `dir`. */
async function linkPackages(dir: string) {
  await mkdir(join(dir, "node_modules/@brickkit"), { recursive: true });
  for (const name of ["core", "cli", "schedules"])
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

it("a compiled app keeps the parts it turns on later, and leaves out those that build.trim.remove names", async () => {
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
  await Bun.write(
    join(dir, "worker.ts"),
    `addEventListener("message", (e: MessageEvent<number>) => postMessage(e.data * 2));`,
  );
  // The build sees no USE, as it sees no variable that only production has.
  const app = `import * as Brick from "@brickkit/core";
import { Effect, Layer, Schema } from "effect";
const use = process.env.USE;
// new Worker(new URL("./gone.ts", import.meta.url));
if (use === "worker") {
  const worker = new Worker(new URL("./worker.ts", import.meta.url));
  worker.onmessage = (e: MessageEvent<number>) => { console.log("worker says", e.data); process.exit(0); };
  worker.postMessage(21);
  await new Promise(() => {});
}
const database = Brick.Database("late", { sqlite: ":memory:", tables: {} });
const late = Brick.Service("late", { database });
const Order = Brick.Workflow.make("Order", { payload: { id: Schema.String }, success: Schema.String, idempotencyKey: ({ id }) => id });
const engine = Layer.unwrap(Effect.sync(() => Brick.workflowEngine(database)));
const orders = Order.toLayer(({ id }) => Effect.succeed("shipped " + id)).pipe(Layer.provideMerge(engine), Layer.provideMerge(database.layer));
if (use === "files") Brick.Files("receipts");
if (use === "webhooks") late.webhook({ name: "paid", verify: () => Effect.succeed(true), replay: false, input: Schema.Struct({}), execute: () => Effect.void });
if (use === "sockets") late.rawSocket({ name: "echo", public: true, message: () => Effect.void });
if (use === "plugins") late.use(Brick.ServicePlugin({ name: "empty", setup: () => ({}) }));
const app = Brick.App({ services: [late], docs: false, telemetry: use === "telemetry" });
if (use) {
  if (use === "workflows") console.log(await Effect.runPromise(Effect.scoped(Effect.provide(Order.execute({ id: "o1" }), orders))));
  console.log("has", use);
  process.exit(0);
}
export default app;
`;
  await Bun.write(join(dir, "app.ts"), app);
  const parts = [
    "files",
    "plugins",
    "sockets",
    "telemetry",
    "webhooks",
    "workflows",
  ];
  // An app's plugin works on the app's files, and not on the bundle that is made of them.
  const plugin = `{ name: "app", setup(build) { build.onLoad({ filter: /server\\.js$/ }, () => { throw new Error("loaded the bundle"); }); } }`;
  const kept = await build(`bundle: true, plugins: [${plugin}]`);
  expect(kept).toMatchObject({ code: 0, stderr: "" });
  expect(kept.stdout).toContain(
    `Not used while the app loaded: brick:files, brick:openapi, ${parts
      .slice(1)
      .map((part) => `brick:${part}`)
      .join(", ")}.`,
  );
  expect((await readdir(join(dir, "dist/brick"))).sort()).toEqual([
    "brick-ir.json",
    "server",
    "server.js.map",
    "worker-0.js.map",
  ]);
  expect(await run("worker")).toContain("worker says 42");
  for (const part of parts) expect(await run(part)).toContain(`has ${part}`);

  const names = JSON.stringify(parts.map((part) => `brick:${part}`));
  const small = await build(`trim: { remove: ${names} }`);
  expect(small).toMatchObject({ code: 0, stderr: "" });
  expect(small.stdout).toContain(
    "Not used while the app loaded: brick:openapi.",
  );
  for (const part of parts)
    expect(await run(part)).toContain(
      `this executable was built without ${part}`,
    );
}, 180_000); // Bun compiles for up to a minute on a slow CI runner.

it("brick build --compile stops for a part it cannot leave out, an asset in a bundle, and a type error", async () => {
  const dir = await tempProject("compile-refused");
  const app = `import * as Brick from "@brickkit/core";
export default Brick.App({ services: [], telemetry: true });
`;
  const refused = async (config: string, code = app) => {
    await Bun.write(join(dir, "app.ts"), code);
    await Bun.write(
      join(dir, "brick.config.ts"),
      `export default { entry: "app.ts", build: { compile: true, ${config} } };`,
    );
    const { code: exit, stderr } = await runCli(["build"], { cwd: dir });
    expect(exit).toBe(1);
    return stderr;
  };
  expect(await refused(`trim: { remove: ["brick:telemetry"] }`)).toContain(
    'the app uses telemetry, and build.trim.remove names "brick:telemetry"',
  );
  expect(await refused(`trim: { remove: ["brick:openapi"] }`)).toContain(
    "or set docs: false in Brick.App()",
  );
  expect(await refused(`trim: { remove: ["brick:file"] }`)).toContain(
    '"brick:file", which is no part of Brick',
  );
  expect(await refused(`trim: { allow: ["brick:files"] }`)).toContain(
    "Brick keeps every part that build.trim.remove does not name",
  );
  for (const file of ["logo.png", "page.html", "style.css"]) {
    await Bun.write(join(dir, file), "a {}");
    expect(
      await refused(
        "bundle: true",
        `// @ts-ignore\nimport file from "./${file}";\nconsole.log(file);\n${app}`,
      ),
    ).toContain(
      `cannot put a file that the app imports into the executable (${file.replace(".png", "")}`,
    );
  }
  expect(
    await refused("bundle: true", `${app}const n: number = "text";\n`),
  ).toContain("TS2322");
}, 180_000); // Bun compiles for up to a minute on a slow CI runner.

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

it("a compiled app runs as it does uncompiled: tables of an engine without a driver, a hook on globalThis, a computed import", async () => {
  const dir = tempDir("brick-compile-same");
  // As after an install for production: every package of core but the SQLite driver.
  const core = join(root, "packages/core");
  const manifest = await Bun.file(join(core, "package.json")).json();
  const app = join(dir, "node_modules/@brickkit");
  await mkdir(app, { recursive: true });
  await cp(join(core, "dist"), join(app, "core/dist"), { recursive: true });
  await Bun.write(join(app, "core/package.json"), JSON.stringify(manifest));
  // A copy too, so that it finds this core and not the repo's.
  for (const part of ["dist", "package.json"])
    await cp(
      join(root, "packages/schedules", part),
      join(app, "schedules", part),
      {
        recursive: true,
      },
    );
  await symlink(join(root, "packages/cli"), join(app, "cli"));
  const { dependencies, peerDependencies } = manifest;
  for (const name of Object.keys({ ...dependencies, ...peerDependencies })) {
    const found = [core, root]
      .map((from) => join(from, "node_modules", name))
      .find((path) => existsSync(path));
    if (!found || name === "@effect/sql-sqlite-bun") continue;
    await mkdir(join(dir, "node_modules", dirname(name)), { recursive: true });
    await symlink(realpathSync(found), join(dir, "node_modules", name));
  }
  // The transpiler refuses the comment, and the bundler does not.
  await Bun.write(
    join(dir, "sub/lazy.ts"),
    `// See \`@jsxRuntime automatic\`, in the docs.
export const lazy = "lazy";
export const itself = () => import("./lazy");`,
  );
  await Bun.write(
    join(dir, "app.ts"),
    `import * as Brick from "@brickkit/core";
import { Effect, Schema } from "effect";
import { scheduleTable } from "@brickkit/schedules";
import "./sub/lazy";
const tables = (engine: "sqlite") => ({
  outbox: Brick.outboxTable(engine),
  audit: Brick.auditTable(engine),
  schedules: scheduleTable(engine),
  patches: Brick.patchTable(engine),
});
const development = tables("sqlite");
const production = tables("postgres" as "sqlite");
const sqlite = Brick.Database("late", { sqlite: ":memory:", tables: development });
const spans: unknown[] = [];
(globalThis as Record<symbol, unknown>)[Symbol.for(Brick.GLOBAL_SYMBOL.spanListeners)] = new Set([(records: unknown[]) => spans.push(...records)]);
const main = Brick.Service("main");
const hello = main.action({ name: "hello", execute: () => Effect.succeed("hello") });
// The build sees another limit than the run, and may not keep it.
main.action({
  name: "limited", method: "GET", public: true,
  input: Schema.Struct({ n: Schema.NumberFromString.check(Schema.isLessThanOrEqualTo(Number(process.env.LIMIT ?? 5))) }),
  output: Schema.Struct({ n: Schema.Int }),
  execute: ({ input }) => Effect.succeed({ n: input.n }),
});
const app = Brick.App({ services: [main], telemetry: true });
export default app;
if (process.env.USE) {
  const limited: number[] = [];
  for (const n of [3, 8, 11, 2.5]) limited.push((await app.fetch(new Request("http://localhost/api/main/limited?n=" + n))).status);
  await app.fetch(new Request("http://localhost/api/main/hello", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
  // An apostrophe in a template starts no text.
  const name = \`it's \${"lazy"}\`.slice(5);
  const lazy = await import("./sub/" + name).then((m) => m.lazy, () => "not found");
  const opened = await Effect.runPromise(Effect.scoped(Effect.provide(sqlite.Database, sqlite.layer))).then(() => "opened", (e) => String(e).includes("@effect/sql-sqlite-bun") ? "no driver" : String(e));
  console.log(JSON.stringify({ tables: Object.keys({ ...development, ...production }), spans: spans.length > 0, limited, lazy, opened }));
  console.log(\`that's \${"it"}\`);
  process.exit(0);
}
`,
  );
  const answer = async (config: string, command: string[]) => {
    await Bun.write(
      join(dir, "brick.config.ts"),
      `export default { entry: "app.ts", build: { ${config} } };`,
    );
    const built = await runCli(["build"], { cwd: dir });
    expect(built.code).toBe(0);
    const ran = Bun.spawnSync(command, {
      cwd: dir,
      env: { ...process.env, USE: "1", LIMIT: "10" },
    });
    return { warned: built.stderr, out: ran.stdout.toString() + ran.stderr };
  };
  const expected = JSON.stringify({
    tables: ["outbox", "audit", "schedules", "patches"],
    spans: true,
    limited: [200, 200, 400, 500],
    lazy: "lazy",
    opened: "no driver",
  });
  const compiled = await answer("compile: true", ["dist/brick/server"]);
  expect(compiled.out).toContain(expected);
  expect(compiled.warned).toBe("");
  const bundled = await answer("compile: true, bundle: true", [
    "dist/brick/server",
  ]);
  expect(bundled.out).toContain(
    expected.replace('"lazy":"lazy"', '"lazy":"not found"'),
  );
  expect(bundled.warned).toContain(
    "app.ts has an import() of a name that is computed",
  );
}, 180_000); // Bun compiles for up to a minute on a slow CI runner.

it("compiles an app whose entry stands where @brickkit/core cannot be found, and checks with the decoders of the build", async () => {
  // A `$` in the path of a package means nothing to the build.
  const dir = join(tempDir("brick-compile-mono"), "a$$b$&c");
  const api = join(dir, "packages/api");
  const modules = join(api, "node_modules");
  const core = join(root, "packages/core");
  await mkdir(join(modules, "@brickkit"), { recursive: true });
  await symlink(join(root, "packages/cli"), join(modules, "@brickkit/cli"));
  for (const part of ["dist", "package.json"])
    await cp(join(core, part), join(modules, "@brickkit/core", part), {
      recursive: true,
    });
  // Effect as a copy, for its path, beside links to what it and core need.
  const effect = realpathSync(join(core, "node_modules/effect"));
  await cp(effect, join(modules, "effect"), { recursive: true });
  for (const from of [dirname(effect), join(core, "node_modules")])
    for (const name of await readdir(from)) {
      if (name.startsWith(".") || existsSync(join(modules, name))) continue;
      await symlink(realpathSync(join(from, name)), join(modules, name));
    }
  await Bun.write(
    join(api, "index.ts"),
    `import * as Brick from "@brickkit/core";
import { Effect, Schema } from "effect";
const main = Brick.Service("main");
// Only a decoder answers this: one that walks the schema also tries the check that throws.
const to = Schema.Union([
  Schema.Struct({ port: Schema.Boolean, url: Schema.String.check(Schema.makeFilter((url) => new URL(url).protocol === "https:")) }),
  Schema.Struct({ port: Schema.String, url: Schema.String }),
]);
main.action({ name: "get", method: "GET", output: Schema.Struct({ to }), execute: () => Effect.succeed({ to: { port: "80", url: "not a url", more: 1 } }) });
export default Brick.App({ services: [main] });
`,
  );
  const deploy = join(dir, "packages/deploy");
  await Bun.write(
    join(deploy, "server.ts"),
    `export { default } from "../api/index";`,
  );
  const built = await runCli(["build", "server.ts", "--compile"], {
    cwd: deploy,
  });
  expect(built.stderr).toBe("");
  expect(built.code).toBe(0);
  const port = freePort();
  const server = Bun.spawn([join(deploy, "dist/brick/server")], {
    env: { ...process.env, PORT: String(port) },
    stdout: "ignore",
  });
  try {
    let answer: unknown;
    await waitFor(async () => {
      const response = await fetch(
        `http://localhost:${port}/api/main/get`,
      ).catch(() => undefined);
      answer = await response?.json();
      return response;
    });
    expect(answer).toEqual({ to: { port: "80", url: "not a url" } });
  } finally {
    server.kill();
    await server.exited;
  }
}, 180_000); // Bun compiles for up to a minute on a slow CI runner.

it("build.bundle makes the executable smaller, as it holds each package once", async () => {
  const dir = await tempProject("compile-size");
  await Bun.write(
    join(dir, "app.ts"),
    `import * as Brick from "@brickkit/core";
import { Effect, Schema } from "effect";
const main = Brick.Service("main");
main.action({ name: "get", method: "GET", output: Schema.Struct({ ok: Schema.Boolean }), execute: () => Effect.succeed({ ok: true }) });
export default Brick.App({ services: [main] });
`,
  );
  const size = async (bundle: boolean) => {
    await Bun.write(
      join(dir, "brick.config.ts"),
      `export default { entry: "app.ts", build: { compile: true, bundle: ${bundle}, outdir: "${bundle}" } };`,
    );
    expect((await runCli(["build"], { cwd: dir })).code).toBe(0);
    return statSync(join(dir, `${bundle}/server`)).size;
  };
  // On Linux this needs the key of the running fiber written out in the bundle (src/effect-literals.ts).
  expect(await size(true)).toBeLessThan(await size(false));
}, 180_000); // Bun compiles for up to a minute on a slow CI runner.

it("stops at what the host cannot run, and gives a build for a worker the role api", async () => {
  const dir = await tempProject("brick-host-build");
  await linkPackages(dir);
  // A package without side effects must not lose what the build writes before the app.
  await Bun.write(join(dir, "package.json"), `{ "sideEffects": false }\n`);
  await Bun.write(
    join(dir, "app.ts"),
    `import * as Brick from "@brickkit/core";
import { Effect } from "effect";
import { schedule, scheduleTable } from "@brickkit/schedules";
const database = Brick.Database("jobs", {
  engine: "postgres",
  tables: { schedules: scheduleTable("postgres") },
});
const jobs = Brick.Service("jobs", { database });
schedule(jobs, { name: "cleanup", every: "1h", run: () => Effect.void });
export const app = Brick.App({ services: [jobs] });
`,
  );
  const refused = await runCli(["build", "app.ts", "--host", "vercel"], {
    cwd: dir,
  });
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain(
    "Brick: the schedule 'jobs.cleanup' would never run on Vercel",
  );
  expect(await readdir(dir)).not.toContain("dist");

  await Bun.write(
    join(dir, "brick.config.ts"),
    `export default { entry: "app.ts", host: { name: "vercel", background: "elsewhere" } };\n`,
  );
  const built = await runCli(["build", "--host", "vercel"], { cwd: dir });
  expect(built.stderr).toBe("");
  expect(built.code).toBe(0);

  const role = async (env: Record<string, string>) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `console.log((await import("./dist/brick/server.js")).app.role)`,
      ],
      { cwd: dir, env: { ...process.env, ...env }, stdout: "pipe" },
    );
    return (await new Response(child.stdout).text()).trim();
  };
  expect(await role({ BRICK_ROLE: "" })).toBe("api");
  expect(await role({ BRICK_ROLE: "worker" })).toBe("worker");

  // The role that the check went by is in the output, also when the server has no BRICK_ROLE.
  await Bun.write(
    join(dir, "brick.config.ts"),
    `export default { entry: "app.ts", host: "vercel" };\n`,
  );
  const inRole = await runCli(["build"], {
    cwd: dir,
    env: { BRICK_ROLE: "api" },
  });
  expect(inRole.code).toBe(0);
  expect(await role({ BRICK_ROLE: "" })).toBe("api");
}, 45000);

it("keeps the role of an app with only a background() loop, and warns", async () => {
  const dir = await tempProject("brick-host-loop");
  await linkPackages(dir);
  await Bun.write(
    join(dir, "app.ts"),
    `import * as Brick from "@brickkit/core";
import { Effect } from "effect";
export const app = Brick.App({
  services: [],
  layer: Brick.background("tick", Effect.void, { every: "1 hour" }),
});
`,
  );
  await Bun.write(
    join(dir, "brick.config.ts"),
    `export default { entry: "app.ts", host: { name: "vercel", background: "elsewhere" } };\n`,
  );
  const built = await runCli(["build"], { cwd: dir });
  expect(built.code).toBe(0);
  expect(built.stderr).toContain(
    "may start a background() loop in each function as well",
  );
  expect(
    await readFile(join(dir, "dist/brick/server.js"), "utf8"),
  ).not.toContain(`BRICK_ROLE ||= "api"`);
}, 30000);
