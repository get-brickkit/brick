import { expect, it } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { catalog } from "../package.json";
import core from "../packages/core/package.json";

const root = join(import.meta.dir, "..");
const run = (cmd: string[], cwd: string) => {
  const done = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const out = done.stdout.toString() + done.stderr.toString();
  if (done.exitCode !== 0) throw new Error(`${cmd.join(" ")}:\n${out}`);
  return out;
};

// The app applies its migrations when it starts, from the folder `brick db generate` writes.
const app = `import * as Brick from "@brickkit/core";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Layer } from "effect";

const notes = sqliteTable("notes", {
  id: text("id").primaryKey(),
  slug: text("slug").unique(),
});
const database = Brick.Database("main", { sqlite: "app.db", tables: { notes } });
export default Brick.App({
  services: [Brick.Service("notes", { database })],
  layer: Layer.effectDiscard(Brick.migrateDatabase(database, "drizzle/main")).pipe(
    Layer.provide(database.layer),
  ),
});
`;

const start = `import { Database } from "bun:sqlite";
import app from "./app.ts";

await app.start();
await app.stop();
const db = new Database("app.db");
db.run("INSERT INTO notes (id, slug) VALUES ('1', 'a')");
console.log(db.query("SELECT count(*) AS n FROM __drizzle_migrations").get().n, "migration applied");
`;

// The app has the SQLite driver alone. A bundle runs on it, and opening Postgres says what to install.
const bundled = `import * as Brick from "@brickkit/core";
import { Effect, Layer } from "effect";

const open = (database: Brick.AnyDatabaseHandle) =>
  Effect.runPromise(
    Effect.scoped(Layer.build(database.layer)).pipe(
      Effect.match({ onSuccess: () => "opened", onFailure: String }),
    ),
  );
console.log("sqlite:", await open(Brick.Database("a", { sqlite: ":memory:", tables: {} })));
console.log("postgres:", await open(Brick.Database("b", { postgres: "postgres://x", tables: {} })));
`;
/** An app on one engine, for `brick build`. */
const served = (setting: string) => `import * as Brick from "@brickkit/core";
const database = Brick.Database("main", { ${setting}, tables: {} });
export default Brick.App({ services: [Brick.Service("a", { database })] });
`;
const startServer = `import { app } from "./server.js";
await app.start().then(() => console.log("started"), (error) => console.log("failed:", Bun.inspect(error)));
process.exit(0);
`;
const vite = `export default {
  ssr: { noExternal: true },
  build: { ssr: "bundled.ts", target: "esnext", outDir: "out-vite" },
};
`;

// The workspace resolves packages a user's install does not: the CLI once ran
// drizzle-kit against a drizzle-orm only the repo had. Install the tarballs
// into a folder outside the repo, as a user does, and run `brick db` there.
it("runs brick db from the packed @brickkit/core and @brickkit/cli", () => {
  for (const pkg of ["core", "cli"])
    if (!existsSync(join(root, "packages", pkg, "dist/index.js")))
      throw new Error(`Build @brickkit/${pkg} first: bun run build`);
  const dir = mkdtempSync(join(tmpdir(), "brick-consumer-"));
  const empty = mkdtempSync(join(tmpdir(), "brick-bundles-"));
  try {
    for (const pkg of ["core", "cli"])
      run(
        ["bun", "pm", "pack", "--destination", dir],
        join(root, "packages", pkg),
      );
    const tarball = (pkg: string) =>
      `file:${join(dir, `brickkit-${pkg}-${core.version}.tgz`)}`;
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        private: true,
        type: "module",
        dependencies: {
          "@brickkit/core": tarball("core"),
          "@brickkit/cli": tarball("cli"),
          "@effect/sql-sqlite-bun": catalog["@effect/sql-sqlite-bun"],
          "drizzle-orm": core.peerDependencies["drizzle-orm"],
          effect: catalog.effect,
        },
      }),
    );
    writeFileSync(join(dir, "app.ts"), app);
    writeFileSync(join(dir, "start.ts"), start);
    run(["bun", "install"], dir);
    const brick = (command: string) =>
      run([join(dir, "node_modules/.bin/brick"), "db", command, "app.ts"], dir);
    expect(brick("generate")).toContain("wrote");
    expect(run(["bun", "start.ts"], dir)).toContain("1 migration applied");
    // migrate reads the record the app wrote, so it runs nothing again.
    expect(brick("migrate")).toContain("applied");
    expect(brick("push")).toContain("no schema changes");
    // Bundlers cope with the driver that is not installed, with no config for it.
    writeFileSync(join(dir, "bundled.ts"), bundled);
    writeFileSync(join(dir, "vite.config.ts"), vite);
    run(
      ["bun", "build", "bundled.ts", "--target=bun", "--outdir=out-bun"],
      dir,
    );
    run([join(root, "packages/cli/node_modules/.bin/vite"), "build"], dir);
    // Away from node_modules, so a driver that was left out of the bundle is missed.
    const alone = (out: string) => {
      const folder = join(empty, out);
      cpSync(join(dir, out), folder, { recursive: true });
      return folder;
    };
    for (const out of ["out-bun", "out-vite"]) {
      const said = run(["bun", "--no-install", "bundled.js"], alone(out));
      expect(said).toContain("sqlite: opened");
      expect(said).toMatch(/postgres: .*install @effect\/sql-pg/);
    }
    // The same of `brick build`, where Bun may download what the bundle leaves out.
    const builtServer = (engine: string, setting: string) => {
      writeFileSync(join(dir, `${engine}.ts`), served(setting));
      const out = `out-${engine}`;
      run(
        [
          join(dir, "node_modules/.bin/brick"),
          "build",
          `${engine}.ts`,
          "--outdir",
          out,
        ],
        dir,
      );
      const folder = alone(out);
      writeFileSync(join(folder, "start.js"), startServer);
      return folder;
    };
    expect(
      run(
        ["bun", "--no-install", "start.js"],
        builtServer("sqlite", `sqlite: ":memory:"`),
      ),
    ).toContain("started");
    expect(
      run(
        ["bun", "start.js"],
        builtServer("postgres", `postgres: "postgres://x"`),
      ),
    ).toContain("install @effect/sql-pg");
    // A CLI installed on its own, as `bunx` or a global install has it, migrates with the app's core.
    const cli = join(dir, "cli");
    mkdirSync(cli);
    writeFileSync(
      join(cli, "package.json"),
      JSON.stringify({
        private: true,
        dependencies: { "@brickkit/cli": tarball("cli") },
      }),
    );
    run(["bun", "install"], cli);
    expect(
      run(
        [join(cli, "node_modules/.bin/brick"), "db", "migrate", "app.ts"],
        dir,
      ),
    ).toContain("applied");
  } finally {
    for (const made of [dir, empty])
      rmSync(made, { recursive: true, force: true });
  }
}, 120_000);
