// Lints, typechecks and tests every example, from the repo root.
//
//   bun scripts/check-examples.ts
//
// An example is a folder of `examples/` with a `package.json`, so a new one is
// checked without a change here. Run it after `bun run build`: lint uses the
// built CLI, and the examples import the built packages.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..");
const cli = join(repoRoot, "packages/cli/dist/bin.js");

/** The examples under `root`, sorted by folder name. */
export function exampleFolders(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        existsSync(join(root, entry.name, "package.json")),
    )
    .map((entry) => entry.name)
    .sort();
}

if (import.meta.main) {
  const examples = exampleFolders(join(repoRoot, "examples"));
  if (examples.length === 0) console.log("No examples to check.");
  const failures: string[] = [];
  for (const example of examples) {
    const cwd = join(repoRoot, "examples", example);
    const checks = [
      ["lint", [process.execPath, cli, "lint"]],
      ["typecheck", [process.execPath, "run", "typecheck"]],
      ["test", [process.execPath, "run", "test"]],
    ] as const;
    for (const [name, command] of checks) {
      console.log(`\n▶ examples/${example}: ${name}`);
      const { exitCode } = Bun.spawnSync([...command], {
        cwd,
        stdio: ["inherit", "inherit", "inherit"],
      });
      if (exitCode !== 0) failures.push(`examples/${example}: ${name}`);
    }
  }
  if (failures.length > 0) {
    console.error(`\nFailed:\n${failures.map((f) => `  ${f}`).join("\n")}`);
    process.exit(1);
  }
}
