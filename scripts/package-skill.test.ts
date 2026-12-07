import { expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import manifest from "../packages/core/package.json";

const root = join(import.meta.dir, "..");
const pkg = join(root, "packages/core");
const run = (cmd: string[], cwd: string) => {
  const done = Bun.spawnSync(cmd, { cwd, stderr: "pipe" });
  if (done.exitCode !== 0)
    throw new Error(`${cmd.join(" ")}: ${done.stderr.toString()}`);
  return done.stdout.toString();
};

// `skills sync` finds the agent skill in node_modules, so the published tarball
// must carry the repository's skills/brick/SKILL.md, unchanged.
it("ships skills/brick/SKILL.md and the LICENSE in the @brickkit/core tarball", () => {
  const out = mkdtempSync(join(tmpdir(), "brick-pack-"));
  try {
    // Packs the dist that `bun run check`, CI and the release workflow build before
    // the tests. A build here would clean and rewrite that dist while other test
    // files run the CLI on it, and take every core for seconds.
    if (!existsSync(join(pkg, "dist/index.js")))
      throw new Error(
        "Build @brickkit/core first: bun run --cwd packages/core build",
      );
    run(["bun", "pm", "pack", "--destination", out], pkg);
    const tarball = join(out, `brickkit-core-${manifest.version}.tgz`);
    const entry = "package/dist/skills/brick/SKILL.md";
    const listing = run(["tar", "-tzf", tarball], out);
    expect(listing).toContain(entry);
    expect(listing).toContain("package/LICENSE");
    expect(run(["tar", "-xzOf", tarball, entry], out)).toBe(
      readFileSync(join(root, "skills/brick/SKILL.md"), "utf8"),
    );
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}, 60_000);
