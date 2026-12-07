import { expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const app = `import { brick, defineDatabase, defineService } from "@brickkit/core";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";

const notes = sqliteTable("notes", {
  id: text("id").primaryKey(),
  slug: text("slug").unique(),
});
const database = defineDatabase({ name: "main", sqlite: "app.db", tables: { notes } });
export default brick({ services: [defineService("notes", { database })] });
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
    run(["bun", "install"], dir);
    const brick = (command: string) =>
      run([join(dir, "node_modules/.bin/brick"), "db", command, "app.ts"], dir);
    expect(brick("generate")).toContain("wrote");
    expect(brick("migrate")).toContain("applied");
    expect(brick("push")).toContain("no schema changes");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
