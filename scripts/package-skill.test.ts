import { expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import manifest from "../packages/effect/package.json";

const root = join(import.meta.dir, "..");
const pkg = join(root, "packages/effect");
const run = (cmd: string[], cwd: string) => {
  const done = Bun.spawnSync(cmd, { cwd, stderr: "pipe" });
  if (done.exitCode !== 0)
    throw new Error(`${cmd.join(" ")}: ${done.stderr.toString()}`);
  return done.stdout.toString();
};

// `skills sync` finds the agent skill in node_modules, so the published tarball
// must carry the repository's skills/brick/SKILL.md, unchanged.
it("ships skills/brick/SKILL.md in the @brickkit/effect tarball", () => {
  const out = mkdtempSync(join(tmpdir(), "brick-pack-"));
  try {
    // Packs the dist that `bun run check` and CI build before the tests. A build
    // here would clean and rewrite that dist while other test files run the CLI
    // on it, and take every core for seconds.
    run(["bun", "pm", "pack", "--destination", out], pkg);
    const tarball = join(out, `brickkit-effect-${manifest.version}.tgz`);
    const entry = "package/dist/skills/brick/SKILL.md";
    expect(run(["tar", "-tzf", tarball], out)).toContain(entry);
    expect(run(["tar", "-xzOf", tarball, entry], out)).toBe(
      readFileSync(join(root, "skills/brick/SKILL.md"), "utf8"),
    );
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}, 60_000);
