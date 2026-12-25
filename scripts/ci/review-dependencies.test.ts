import { $ } from "bun";
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runScript } from "./run-script.ts";

const DAY = 86_400_000;
const releases: Record<string, Record<string, unknown>> = {
  "good-one": { license: "(GPL-3.0 OR MIT)" },
  "too-new": { license: "MIT", age: 1 },
  ours: { license: "MIT", age: 1 },
  copyleft: { license: "AGPL-3.0" },
  images: { license: "LGPL-3.0-or-later" },
  "both-sides": { license: "MIT AND GPL-3.0" },
  nameless: {},
  khroma: { license: "GPL-3.0" },
  "@effect/wa-sqlite": {},
  runs: { license: "MIT", scripts: { postinstall: "node x.js" } },
  "taken-back": { unpublished: true },
  sneaky: { license: "MIT\n::add-mask::x" },
};
const npm = Bun.serve({
  port: 0,
  fetch(request) {
    const found =
      releases[decodeURIComponent(new URL(request.url).pathname.slice(1))];
    if (!found) return new Response("", { status: 404 });
    if (found.unpublished) return Response.json({ time: {} });
    const { age = 30, ...release } = {
      dist: { integrity: "sha512-b" },
      ...found,
    };
    const at = new Date(Date.now() - (age as number) * DAY).toISOString();
    return Response.json({
      time: { "1.0.0": at },
      versions: { "1.0.0": release },
    });
  },
});
const root = mkdtempSync(join(tmpdir(), "brick-review-"));
afterAll(async () => {
  await npm.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const BUNFIG =
  '[install]\nminimumReleaseAge = 259200\nminimumReleaseAgeExcludes = ["ours"]\n';

let count = 0;
/**
 * Reviews a commit that adds `added` to the lockfile. `users` are the ones a published package depends on after it,
 * `known` was in the lockfile before, and `trusted` is what the package of the workspace lets run at install.
 */
async function review(
  added: Record<string, unknown[]>,
  {
    manifest = {},
    files = {},
    users = [],
    known,
    trusted,
    own = {},
  }: {
    manifest?: object;
    files?: Record<string, string>;
    users?: string[];
    known?: Record<string, unknown[]>;
    trusted?: string[];
    own?: object;
  } = {},
) {
  const dir = join(root, String(count++));
  const write = async (packages: object, extra: object, needs: string[]) => {
    const x = {
      name: "@brickkit/x",
      dependencies: Object.fromEntries(needs.map((name) => [name, "^1.0.0"])),
    };
    const workspace = ["@brickkit/x@workspace:packages/x"];
    await Bun.write(
      join(dir, "bun.lock"),
      JSON.stringify({
        workspaces: { "": { name: "root" }, "packages/x": x },
        packages: { "@brickkit/x": workspace, ...packages },
      }),
    );
    await Bun.write(
      join(dir, "packages/x/package.json"),
      JSON.stringify({ ...x, ...own, trustedDependencies: trusted }),
    );
    await Bun.write(
      join(dir, "package.json"),
      JSON.stringify({ trustedDependencies: [], ...extra }),
    );
  };
  const git = (...args: string[]) =>
    $`git -c user.name=t -c user.email=t@example.com -c commit.gpgsign=false ${args}`
      .cwd(dir)
      .quiet();
  const old = {
    old: ["old@1.0.0", "", {}, "sha512-a"],
    ...known,
  };
  await Bun.write(join(dir, "bunfig.toml"), BUNFIG);
  await Bun.write(
    join(dir, "scripts/ci/audit.ts"),
    '{ "GHSA-aaaa-bbbb-cccc": "" }',
  );
  await write(old, {}, []);
  await git("init", "-q");
  await git("add", ".");
  await git("commit", "-qm", "base");
  await write({ ...old, ...added }, manifest, users);
  for (const [path, text] of Object.entries(files))
    await Bun.write(join(dir, path), text);
  await git("add", ".");
  await git("commit", "-qm", "change", "--allow-empty");
  return runScript("review-dependencies.ts", ["HEAD^1", npm.url.origin], {
    cwd: dir,
  });
}
const from = (name: string) => ({
  [name]: [`${name}@1.0.0`, "", {}, "sha512-b"],
});

describe.concurrent("the review of new dependencies", () => {
  it("passes a change that adds nothing", async () => {
    const { code, text } = await review({});
    expect(text).toContain(
      "Packages added, updated or moved: 0. Patches changed: 0.",
    );
    expect(code).toBe(0);
  });

  it("names a new package and passes it when nothing is wrong with it", async () => {
    const { code, text } = await review(from("good-one"));
    expect(text).toContain(
      "::warning file=bun.lock::good-one (tooling) is a new package.",
    );
    expect(code).toBe(0);
  });

  it("says when a new package reaches the users of Brick", async () => {
    const { text } = await review(from("runs"), { users: ["runs"] });
    expect(text).toContain("runs (published) is a new package.");
    expect(text).toContain("npm runs it for the users of Brick");
  });

  it.each([
    ["too-new", "was published 1.0 days ago"],
    ["copyleft", '(tooling) has the licence "AGPL-3.0"'],
    ["both-sides", '(tooling) has the licence "MIT AND GPL-3.0"'],
    ["nameless", '(tooling) has the licence "none"'],
    // An exception holds only for what the package said when it was made.
    ["khroma", '(tooling) has the licence "GPL-3.0"'],
  ])("fails on %s", async (name, reason) => {
    const { code, text } = await review(from(name));
    expect(text).toContain(`::error file=bun.lock::${name}@1.0.0 ${reason}`);
    expect(code).toBe(1);
  });

  it("fails on a package that npm does not have, and still reviews the rest", async () => {
    const { code, text } = await review({
      ...from("gone"),
      ...from("taken-back"),
      ...from("good-one"),
    });
    expect(text).toContain("gone@1.0.0 is not on the npm registry");
    expect(text).toContain("taken-back@1.0.0 is not on the npm registry");
    expect(text).toContain("good-one (tooling) is a new package.");
    expect(code).toBe(1);
  });

  it("allows some licences only for what never leaves the repository", async () => {
    expect((await review(from("images"))).code).toBe(0);
    const shipped = await review(from("images"), { users: ["images"] });
    expect(shipped.text).toContain(
      'images@1.0.0 (published) has the licence "LGPL-3.0-or-later"',
    );
    expect(shipped.code).toBe(1);
  });

  it("reviews a package that was tooling and now reaches the users", async () => {
    const { code, text } = await review(
      {},
      { known: from("images"), users: ["images"] },
    );
    expect(text).toContain("images was tooling and is now published");
    expect(text).toContain('(published) has the licence "LGPL-3.0-or-later"');
    expect(code).toBe(1);
    // With another version at the same time, too.
    const older = ["good-one@0.9.0", "", {}, "sha512-b"];
    const updated = await review(from("good-one"), {
      known: { "good-one": older },
      users: ["good-one"],
    });
    expect(updated.text).toContain("good-one was tooling and is now published");
    expect(updated.code).toBe(0);
  });

  it("knows a package whose licence is only in its LICENSE file", async () => {
    expect((await review(from("@effect/wa-sqlite"))).code).toBe(0);
  });

  it("lets a package named in bunfig.toml in early", async () => {
    expect((await review(from("ours"))).code).toBe(0);
  });

  const COMMIT = "0123456789abcdef0123456789abcdef01234567";
  const preview = `@effect/ui@https://pkg.pr.new/Effect-TS/ui/@effect/ui@`;
  it.each([
    [
      "another registry",
      ["evil@1.0.0", "https://npm.evil.test/", {}, "sha512-b"],
    ],
    ["a git address", ["evil@github:evil/evil#abc", {}, "evil-evil-abc"]],
    ["a preview that names no commit", [`${preview}main`, {}, "sha512-b"]],
  ])("fails on a package from %s", async (_, entry) => {
    const { code, text } = await review({ evil: entry });
    expect(text).toContain("does not come from the npm registry");
    expect(code).toBe(1);
  });

  it("points at a new preview of a package that may be one", async () => {
    const entry = [`${preview}${COMMIT}`, {}, "sha512-b"];
    const { code, text } = await review({ "@effect/ui": entry });
    expect(text).toContain("is new code from outside npm");
    expect(code).toBe(0);
    const moved = await review(
      {},
      { known: { "@effect/ui": entry }, users: ["@effect/ui"] },
    );
    expect(moved.text).toContain(
      "@effect/ui, from outside npm, was tooling and is now published.",
    );
    expect(moved.text).not.toContain("is new code");
  });

  it.each([
    ["npm", "good-one", ["good-one@1.0.0", "", {}, ""]],
    ["a preview", "@effect/ui", [`${preview}${COMMIT}`, {}]],
  ])(
    "fails on a package from %s without a checksum",
    async (_, name, entry) => {
      const { code, text } = await review({ [name]: entry });
      expect(text).toContain("has no checksum");
      expect(code).toBe(1);
    },
  );

  it("fails when a package keeps its version and gets other content", async () => {
    const other = await review({ old: ["old@1.0.0", "", {}, "sha512-other"] });
    expect(other.text).toContain("old@1.0.0 has another checksum than before");
    expect(other.code).toBe(1);
    const moved = await review({
      old: ["old@1.0.0", "https://npm.evil.test/", {}, "sha512-a"],
    });
    expect(moved.text).toContain(
      "old@1.0.0 does not come from the npm registry",
    );
    expect(moved.code).toBe(1);
  });

  it("fails when a new package has another checksum than on npm", async () => {
    const forged = ["good-one@1.0.0", "", {}, "sha512-forged"];
    const { code, text } = await review({ "good-one": forged });
    expect(text).toContain(
      "good-one@1.0.0 has another checksum than on the npm",
    );
    expect(code).toBe(1);
    // Behind an honest entry of the same version, too.
    const second = await review({
      ...from("good-one"),
      "old/good-one": forged,
    });
    expect(second.text).toContain("has another checksum than on the npm");
    expect(second.code).toBe(1);
  });

  it.each([
    [".env", { files: { ".env": "BUN_CONFIG_REGISTRY=https://e.test/" } }],
    [".npmrc", { files: { ".npmrc": "registry=https://npm.evil.test/" } }],
    ["www/.npmrc", { files: { "www/.npmrc": "@x:registry=https://e.test/" } }],
    [
      "bunfig.toml",
      { files: { "bunfig.toml": `${BUNFIG}registry = "https://e.test/"\n` } },
    ],
    [
      "bunfig.toml",
      {
        files: {
          "bunfig.toml": `${BUNFIG}scopes = { x = "https://e.test/" }\n`,
        },
      },
    ],
    [
      "packages/x/bunfig.toml",
      {
        files: {
          "packages/x/bunfig.toml": '[install]\nregistry = "https://e.test/"\n',
        },
      },
    ],
    [
      "packages/x/package.json",
      { own: { publishConfig: { registry: "https://e.test/" } } },
    ],
    [
      "packages/x/package.json",
      { own: { publishConfig: { "@brickkit:registry": "https://e.test/" } } },
    ],
  ])("fails when %s names a registry", async (file, change) => {
    const { code, text } = await review({}, change);
    expect(text).toContain(`::error file=${file}::`);
    expect(code).toBe(1);
  });

  it("warns when the change makes a rule weaker", async () => {
    const { code, text } = await review(
      {},
      {
        files: {
          "bunfig.toml":
            '[install]\nminimumReleaseAge = 1\nminimumReleaseAgeExcludes = ["ours", "theirs"]\n',
          "scripts/ci/changes.sh": "echo www=false",
          "scripts/ci/x.test.ts": "",
          "scripts/ci/audit.ts":
            '{ "GHSA-aaaa-bbbb-cccc": "", "GHSA-dddd-eeee-ffff": "" }',
        },
      },
    );
    for (const warning of [
      "bunfig.toml::New versions wait 1 seconds now. Before, they waited 259200.",
      "bunfig.toml::New versions no longer wait for: theirs.",
      "scripts/ci/audit.ts::The audit no longer fails on: GHSA-dddd-eeee-ffff.",
      "scripts/ci/audit.ts::This file holds rules of these checks.",
      "scripts/ci/changes.sh::This file holds rules of these checks.",
    ])
      expect(text).toContain(`::warning file=${warning}`);
    expect(text).not.toContain("x.test.ts");
    expect(code).toBe(0);
  });

  it("warns about an install script, and fails when the change lets it run", async () => {
    const quiet = await review(from("runs"));
    expect(quiet.text).toContain(
      "runs@1.0.0 has an install script. Bun does not run it.",
    );
    expect(quiet.code).toBe(0);
    const trusted = await review(from("runs"), {
      manifest: { trustedDependencies: ["runs"] },
    });
    expect(trusted.text).toContain(
      "::error file=package.json::runs may run its install script",
    );
    expect(trusted.code).toBe(1);
    const inWorkspace = await review(from("runs"), { trusted: ["runs"] });
    expect(inWorkspace.text).toContain(
      "::error file=packages/x/package.json::runs may run its install script",
    );
    expect(inWorkspace.code).toBe(1);
    const unset = await review(
      {},
      { manifest: { trustedDependencies: undefined } },
    );
    expect(unset.text).toContain("trustedDependencies is missing");
    expect(unset.code).toBe(1);
  });

  it("points at a changed patch, wherever package.json keeps it", async () => {
    const { code, text } = await review(
      {},
      {
        manifest: { patchedDependencies: { "old@1.0.0": "elsewhere/o.patch" } },
        files: { "patches/other.patch": "x", "elsewhere/o.patch": "y" },
      },
    );
    expect(text).toContain("::warning file=patches/other.patch::");
    expect(text).toContain("::warning file=elsewhere/o.patch::");
    expect(code).toBe(0);
  });

  it("does not let the registry or the lockfile write a workflow command", async () => {
    const { code, text } = await review(from("sneaky"));
    expect(code).toBe(1);
    expect(text).not.toMatch(/^::add-mask::/m);
    const line = await review({ x: ["gone\n::add-mask::x@1.0.0", "", {}, ""] });
    expect(line.code).toBe(1);
    expect(line.text).not.toMatch(/^::add-mask::/m);
  });
});
