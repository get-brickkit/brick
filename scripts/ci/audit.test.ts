import { afterAll, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inRange, reaches } from "./lockfile.ts";
import { runScript } from "./run-script.ts";

const entry = (id: string, needs = {}) =>
  [id, "", needs, "sha512-a"] as [string, ...unknown[]];

it("says which packages reach the users of Brick", () => {
  const found = reaches({
    workspaces: {
      "": { name: "root", devDependencies: { linter: "1" } },
      "packages/x": {
        name: "@brickkit/x",
        dependencies: { direct: "1" },
        peerDependencies: { "@brickkit/y": "1", peer: "1" },
        optionalPeers: ["peer"],
        devDependencies: { builder: "1", direct: "1" },
      },
      www: { name: "www", dependencies: { site: "1", shared: "2" } },
    },
    packages: {
      "@brickkit/x": ["@brickkit/x@workspace:packages/x"],
      builder: entry("builder@1.0.0"),
      direct: entry("direct@1.0.0", {
        dependencies: { "@scope/deep": "1" },
        peerDependencies: { unused: "1" },
        optionalPeers: ["unused"],
      }),
      "@scope/deep": entry("@scope/deep@1.0.0", {
        dependencies: { shared: "1" },
      }),
      // The nearest version wins, as in node_modules.
      "@scope/deep/shared": entry("shared@1.0.0"),
      shared: entry("shared@2.0.0"),
      peer: entry("peer@1.0.0"),
      unused: entry("unused@1.0.0"),
      linter: entry("linter@1.0.0"),
      site: entry("site@1.0.0"),
    },
  });
  expect(Object.fromEntries(found)).toEqual({
    "direct@1.0.0": "published",
    "@scope/deep@1.0.0": "published",
    "shared@1.0.0": "published",
    "peer@1.0.0": "published",
    "builder@1.0.0": "build",
    "shared@2.0.0": "tooling",
    "unused@1.0.0": "tooling",
    "linter@1.0.0": "tooling",
    "site@1.0.0": "tooling",
  });
});

it("finds a prerelease in the range of an advisory", () => {
  const cases: [version: string, range: string, held: boolean][] = [
    ["1.0.0-rc.6", "<1.0.1", true],
    ["2.0.0-beta.88", ">=1.0.0 <2.0.0", true],
    ["2.0.0-beta.88", ">= 2.0.0-beta.90, < 3.0.0", false],
    ["7.0.6", ">=7.0.0 <7.1.0", true],
    ["7.1.0", ">=7.0.0 <7.1.0", false],
    ["11.0.7", ">=7.4.0 <=11.0.7", true],
    ["5.0.0", "<4 || >=5 <5.0.1", true],
    ["4.5.0", "<4 || >=5 <5.0.1", false],
    ["1.2.3", "=1.2.4", false],
    // Not a range this reads: better one alarm too many.
    ["1.2.3", "~1.1.0", true],
    ["1.1.0", "1.0.0 - 1.2.3", true],
    ["1.2.3", "*", true],
  ];
  for (const [version, range, held] of cases)
    expect([version, range, inRange(version, range)]).toEqual([
      version,
      range,
      held,
    ]);
});

const dir = mkdtempSync(join(tmpdir(), "brick-audit-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Audits a project whose one dependency, `left`, has a hole of this severity. */
async function audit(severity: string | undefined, status = 200) {
  const npm = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json(
        severity
          ? {
              left: [
                {
                  id: 1,
                  url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc",
                  title: "A hole",
                  severity,
                  vulnerable_versions: "<1.0.1",
                },
              ],
            }
          : {},
        { status },
      ),
  });
  const dependencies = { left: "1.0.0" };
  await Bun.write(
    join(dir, "package.json"),
    JSON.stringify({ name: "root", dependencies }),
  );
  await Bun.write(
    join(dir, "bun.lock"),
    JSON.stringify({
      lockfileVersion: 1,
      workspaces: { "": { name: "root", dependencies } },
      packages: { left: entry("left@1.0.0") },
    }),
  );
  try {
    return await runScript("audit.ts", [], {
      cwd: dir,
      env: { NPM_CONFIG_REGISTRY: npm.url.href },
    });
  } finally {
    await npm.stop(true);
  }
}

it("fails on a high or critical hole, and only names a smaller one", async () => {
  for (const severity of ["high", "critical"]) {
    const { code, text } = await audit(severity);
    expect(text).toContain(
      `::error file=bun.lock::left@1.0.0 (only www, examples and tooling use it) ${severity}: A hole`,
    );
    expect(code).toBe(1);
  }
  const small = await audit("moderate");
  expect(small.text).toContain("left@1.0.0");
  expect(small.code).toBe(0);
  expect((await audit(undefined)).code).toBe(0);
});

it("fails when the registry does not answer", async () => {
  expect((await audit(undefined, 500)).code).not.toBe(0);
});
