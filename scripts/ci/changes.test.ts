import { afterAll, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runScript } from "./run-script.ts";

const dir = mkdtempSync(join(tmpdir(), "brick-changes-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const git = (...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd: dir, stdio: "pipe" },
  );
git("init", "-q");
git("commit", "-qm", "base", "--allow-empty", "--no-gpg-sign");

async function reach(files: string[], event = "pull_request") {
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), "x");
  }
  git("add", ".");
  git("commit", "-qm", "change", "--no-gpg-sign");
  const { code, text } = await runScript("changes.sh", [], {
    cwd: dir,
    env: { GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: "/dev/null" },
  });
  git("reset", "-q", "--hard", "HEAD^1");
  expect(code).toBe(0);
  return Object.fromEntries(
    text
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  );
}
const nothing = { packages: "false", www: "false" };
const site = { packages: "false", www: "true" };
const everything = { packages: "true", www: "true" };

it("skips everything for documents only", async () => {
  const documents = [
    "README.md",
    "packages/core/DESIGN.md",
    ".github/ISSUE_TEMPLATE/bug_report.yml",
  ];
  expect(await reach(documents)).toEqual(nothing);
});

it("runs only the site for a change of the site", async () => {
  const blog = "www/content/blog/a (draft)/post.mdx";
  expect(await reach(["README.md", blog, "www/src/a.ts"])).toEqual(site);
});

it("runs everything for code, for the docs pages a test reads, and for the workflows", async () => {
  for (const file of [
    "packages/core/src/a.ts",
    "packages/cli/templates/base/README.md",
    "skills/brick/SKILL.md",
    "www/content/docs/(docs)/a.mdx",
    "www/scripts/docs-pages.ts",
    ".github/workflows/ci.yml",
    "bun.lock",
    "CHANGELOG.md",
  ])
    expect([file, await reach(["README.md", file])]).toEqual([
      file,
      everything,
    ]);
});

it("runs everything outside a pull request", async () => {
  expect(await reach(["README.md"], "push")).toEqual(everything);
});
