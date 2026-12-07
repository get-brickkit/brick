import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import core from "../packages/core/package.json";
import { createApp, type Database } from "../packages/cli/src/new";

// `brick new` writes an app that works the moment it is installed. This test
// installs the packed @brickkit/core and @brickkit/cli into folders outside the
// repo, as a user's machine has them, creates an app from the packed CLI's
// templates, and runs every command its README tells a user to run.
const root = join(import.meta.dir, "..");
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
if (!TEST_DATABASE_URL && process.env.CI)
  throw new Error("Set TEST_DATABASE_URL to run the Postgres app");

const run = (cmd: string[], cwd: string, env: Record<string, string> = {}) => {
  const done = Bun.spawnSync(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  const out = done.stdout.toString() + done.stderr.toString();
  if (done.exitCode !== 0) throw new Error(`${cmd.join(" ")}:\n${out}`);
  return out;
};

const scratch = mkdtempSync(join(tmpdir(), "brick-create-"));
const tarball = (pkg: string) =>
  join(scratch, `brickkit-${pkg}-${core.version}.tgz`);
const packages = {
  core: `file:${tarball("core")}`,
  cli: `file:${tarball("cli")}`,
};

beforeAll(() => {
  for (const pkg of ["core", "cli"]) {
    if (!existsSync(join(root, "packages", pkg, "dist/index.js")))
      throw new Error(`Build @brickkit/${pkg} first: bun run build`);
    run(
      ["bun", "pm", "pack", "--destination", scratch],
      join(root, "packages", pkg),
    );
  }
});
// rm is several times faster than rmSync on the installed node_modules folders.
// Detached: removing the installed node_modules folders takes longer than a hook may.
afterAll(() => void Bun.spawn(["rm", "-rf", scratch]).unref());

/** Start `brick dev` in `dir` and call the app; stop it with SIGINT. */
async function callDevServer(dir: string, env: Record<string, string>) {
  const port = Bun.serve({ port: 0, fetch: () => new Response() });
  const dashboard = Bun.serve({ port: 0, fetch: () => new Response() });
  const ports = [String(port.port), String(dashboard.port)] as const;
  await port.stop(true);
  await dashboard.stop(true);
  const dev = Bun.spawn(
    [
      join(dir, "node_modules/.bin/brick"),
      "dev",
      "--port",
      ports[0],
      "--dashboard-port",
      ports[1],
    ],
    {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...env },
    },
  );
  let output = "";
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) output += new TextDecoder().decode(chunk);
  };
  void collect(dev.stdout);
  void collect(dev.stderr);
  try {
    const base = `http://localhost:${ports[0]}`;
    for (
      let waited = 0;
      !output.includes("API Gateway running");
      waited += 50
    ) {
      if (dev.exitCode !== null || waited > 30_000)
        throw new Error(`brick dev did not start:\n${output}`);
      await Bun.sleep(50);
    }
    const post = await fetch(`${base}/api/todos/todo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Write docs" }),
    });
    expect(post.status).toBe(200);
    // The title is 1 to 200 characters.
    for (const title of ["", "x".repeat(201)]) {
      const refused = await fetch(`${base}/api/todos/todo`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title }),
      });
      expect(refused.status).toBe(400);
    }
    const todo = (await post.json()) as { id: string; title: string };
    expect(todo.title).toBe("Write docs");
    const done = await fetch(`${base}/api/todos/todo/${todo.id}/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(await done.json()).toEqual({ id: todo.id, done: true });
    const summary = await fetch(`${base}/api/todos/get-summary`);
    expect(((await summary.json()) as { done: number }).done).toBeGreaterThan(
      0,
    );
  } finally {
    dev.kill("SIGINT");
    await dev.exited;
  }
}

async function makeApp(database: Database, env: Record<string, string>) {
  // Brick's own CLI, packed and installed on its own, writes the same tree.
  const tool = join(scratch, `tool-${database}`);
  mkdirSync(tool, { recursive: true });
  writeFileSync(
    join(tool, "package.json"),
    JSON.stringify({
      private: true,
      dependencies: { "@brickkit/cli": packages.cli },
    }),
  );
  run(["bun", "install"], tool);
  const fresh = join(scratch, `fresh-${database}`);
  mkdirSync(fresh, { recursive: true });
  run(
    [
      join(tool, "node_modules/.bin/brick"),
      "new",
      "app",
      "--yes",
      "--db",
      database,
      "--no-install",
      "--no-git",
    ],
    fresh,
  );
  const shipped = run(["find", "app", "-type", "f"], fresh)
    .trim()
    .split("\n")
    .sort();

  // The app that is created, installed, migrated and put under git by `createApp`.
  // A machine with no git identity (CI) cannot make the first commit without one.
  Object.assign(process.env, {
    GIT_AUTHOR_NAME: "brick",
    GIT_AUTHOR_EMAIL: "brick@example.com",
    GIT_COMMITTER_NAME: "brick",
    GIT_COMMITTER_EMAIL: "brick@example.com",
  });
  const cwd = join(scratch, `app-${database}`);
  mkdirSync(cwd, { recursive: true });
  const dir = await createApp(
    {
      name: "app",
      database,
      template: "api",
      agent: true,
      install: true,
      git: true,
    },
    cwd,
    packages,
  );
  const created = run(
    [
      "find",
      "app",
      "-type",
      "f",
      "-not",
      "-path",
      "app/node_modules/*",
      "-not",
      "-path",
      "app/.git/*",
    ],
    cwd,
  )
    .trim()
    .split("\n");
  for (const file of shipped) expect(created).toContain(file);
  expect(existsSync(join(dir, ".git"))).toBe(true);
  // The first commit holds the lockfiles, and nothing is left untracked.
  expect(run(["git", "status", "--porcelain"], dir)).toBe("");
  expect(run(["git", "ls-files"], dir)).toContain("skills-lock.json");
  expect(run(["git", "ls-files"], dir)).toContain("bun.lock");
  expect(existsSync(join(dir, "drizzle/main"))).toBe(true);
  // The app is exactly what the CLI wrote: lint, types, tests and the dev server pass as it is.
  const brick = (...args: string[]) =>
    run([join(dir, "node_modules/.bin/brick"), ...args], dir, env);
  expect(brick("lint")).toContain("No lint problems");
  expect(brick("db", "generate")).toContain("no schema changes");
  expect(run(["bun", "run", "typecheck"], dir, env)).not.toContain("error");
  expect(run(["bun", "test"], dir, env)).toContain("3 pass");
  await callDevServer(dir, env);
  // The services manifest is what `brick gen manifest` writes, so the commit holds no drift.
  const manifest = await Bun.file(join(dir, "_brick/services.gen.ts")).text();
  brick("gen", "manifest");
  expect(await Bun.file(join(dir, "_brick/services.gen.ts")).text()).toBe(
    manifest,
  );
}

describe("brick new: the api template from packed tarballs", () => {
  it("runs on SQLite", () => makeApp("sqlite", {}), 120_000);

  it.skipIf(!TEST_DATABASE_URL)(
    "runs on Postgres",
    async () => {
      const database = `brick_create_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const admin = new SQL(TEST_DATABASE_URL!);
      await admin.unsafe(`CREATE DATABASE ${database}`);
      try {
        const url = new URL(TEST_DATABASE_URL!);
        url.pathname = `/${database}`;
        await makeApp("postgres", { DATABASE_URL: url.toString() });
      } finally {
        await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`);
        await admin.close();
      }
    },
    120_000,
  );
});
