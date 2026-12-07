import { expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import core from "../packages/core/package.json";

const root = join(import.meta.dir, "..");
const run = (cmd: string[], cwd: string) => {
  const done = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const out = done.stdout.toString() + done.stderr.toString();
  if (done.exitCode !== 0) throw new Error(`${cmd.join(" ")}:\n${out}`);
  return out;
};

// The app applies its migrations when it starts, from the folder `brick db generate` writes.
const app = `import { brick, defineDatabase, defineService, migrateDatabase } from "@brickkit/core";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Layer } from "effect";

const notes = sqliteTable("notes", {
  id: text("id").primaryKey(),
  slug: text("slug").unique(),
});
const database = defineDatabase({ name: "main", sqlite: "app.db", tables: { notes } });
export default brick({
  services: [defineService("notes", { database })],
  layer: Layer.effectDiscard(migrateDatabase(database, "drizzle/main")).pipe(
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

// The workspace resolves packages a user's install does not: the CLI once ran
// drizzle-kit against a drizzle-orm only the repo had. Install the tarballs
// into a folder outside the repo, as a user does, and run `brick db` there.
it("runs brick db from the packed @brickkit/core and @brickkit/cli", () => {
  for (const pkg of ["core", "cli"])
    if (!existsSync(join(root, "packages", pkg, "dist/index.js")))
      throw new Error(`Build @brickkit/${pkg} first: bun run build`);
  const dir = mkdtempSync(join(tmpdir(), "brick-consumer-"));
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
          "@effect/sql-sqlite-bun":
            core.devDependencies["@effect/sql-sqlite-bun"],
          "drizzle-orm": core.peerDependencies["drizzle-orm"],
          effect: core.devDependencies.effect,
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
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
