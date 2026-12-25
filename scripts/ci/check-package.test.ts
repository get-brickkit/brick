import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runScript } from "./run-script.ts";

const root = mkdtempSync(join(tmpdir(), "brick-check-package-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const core = {
  name: "@brickkit/core",
  peerDependencies: { effect: "^4.2.1", "@effect/sql-pg": "^4.2.1" },
  peerDependenciesMeta: { "@effect/sql-pg": { optional: true } },
};
const good = {
  LICENSE: "MIT",
  "README.md": "Brick",
  "dist/index.js":
    'import { Effect } from "effect";\nimport "node:fs";\nexport const pg = () => import("@effect/sql-pg/PgClient");\nexport { Effect };',
  "dist/index.js.map": JSON.stringify({ sources: ["../src/index.ts"] }),
  "dist/skills/brick/SKILL.md": "# Brick",
  "dist/client.js": "",
};

let count = 0;
async function check(files: Record<string, string>, manifest: object = core) {
  const dir = join(root, String(count++));
  const all = { ...good, "package.json": JSON.stringify(manifest), ...files };
  for (const [path, text] of Object.entries(all))
    await Bun.write(join(dir, "package", path), text);
  return runScript("check-package.ts", [join(dir, "package")]);
}

describe.concurrent("the check of a package", () => {
  it("passes a package that ships what it should", async () => {
    const { code, text } = await check({});
    expect(text).toContain("@brickkit/core: 7 files, 0 problems");
    expect(code).toBe(0);
  });

  it.each([
    [".env", "A=1"],
    ["dist/index.test.js", ""],
    ["dist/notes.txt", ""],
    ["src/index.ts", ""],
    [".npmrc", ""],
  ])("fails on the file %s", async (path, content) => {
    const { code, text } = await check({ [path]: content });
    expect(text).toContain(`${path}: not a file this package ships`);
    expect(code).toBe(1);
  });

  it("fails on a package that lacks what an app needs of it", async () => {
    const dir = join(root, "empty");
    await Bun.write(join(dir, "package.json"), JSON.stringify(core));
    const { code, text } = await runScript("check-package.ts", [dir]);
    for (const file of ["README.md", "dist/index.js", "dist/client.js"])
      expect(text).toContain(`${file}: missing`);
    expect(code).toBe(1);
    const exports = { "./host": { import: "./dist/host.js" } };
    const partial = await check({}, { ...core, exports });
    expect(partial.text).toContain("dist/host.js: missing");
    expect(partial.code).toBe(1);
  });

  it("fails on a script that runs at install", async () => {
    const scripts = { postinstall: "node x.js" };
    const { code, text } = await check({}, { ...core, scripts });
    expect(text).toContain('"postinstall" would run at every install');
    expect(code).toBe(1);
  });

  it.each([
    "/builder/work/src/index.ts",
    "file:///builder/src/index.ts",
    "../../../secret/index.ts",
  ])("fails on a source map that names %s", async (source) => {
    const map = JSON.stringify({ sources: [source] });
    const { code, text } = await check({ "dist/index.js.map": map });
    expect(text).toContain("names a source outside packages");
    expect(code).toBe(1);
  });

  it("fails on the home folder of the machine that built it", async () => {
    // Joined here, so that this file names no such folder itself.
    const home = ["", "Users", "someone"].join("/");
    const { code, text } = await check({
      "dist/a.js": `export const at = "${home}/brick";`,
    });
    expect(text).toContain(`dist/a.js: names a private folder, ${home}`);
    expect(code).toBe(1);
  });

  it("holds core to effect, drizzle-orm and builtins", async () => {
    const undeclared = await check({ "dist/a.js": 'import "lodash";' });
    expect(undeclared.text).toContain("imports lodash, which is not declared");
    expect(undeclared.code).toBe(1);

    const optional = await check({ "dist/a.js": 'import "@effect/sql-pg";' });
    expect(optional.text).toContain("core must not import @effect/sql-pg");
    expect(optional.code).toBe(1);

    const needs = await check({}, { ...core, dependencies: { zod: "^4.0.0" } });
    expect(needs.text).toContain("core must not need zod");
    expect(needs.code).toBe(1);
  });

  it("fails on a package it has no list for", async () => {
    const { code, text } = await check({}, { name: "@brickkit/new" });
    expect(text).toContain("scripts/ci/check-package.ts lists no files");
    expect(code).toBe(1);
  });
});
