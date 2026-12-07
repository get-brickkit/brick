import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { docsPagePaths } from "../scripts/docs-pages";

test("docs pages follow Fumadocs paths: groups are dropped and index is its folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "docs-pages-"));
  try {
    for (const file of [
      "(docs)/index.mdx",
      "(docs)/quickstart.mdx",
      "(docs)/meta.json",
      "plugins/index.mdx",
      "plugins/built-in.mdx",
      "reference/api/core.mdx",
    ]) {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), "");
    }
    expect(docsPagePaths(dir)).toEqual([
      "/docs",
      "/docs/plugins",
      "/docs/plugins/built-in",
      "/docs/quickstart",
      "/docs/reference/api/core",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("drafts are not pages", () => {
  const dir = mkdtempSync(join(tmpdir(), "docs-pages-"));
  try {
    writeFileSync(join(dir, "written.mdx"), "---\ntitle: A\n---\nBody\n");
    writeFileSync(
      join(dir, "planned.mdx"),
      "---\ntitle: B\ndraft: true\n---\n",
    );
    expect(docsPagePaths(dir)).toEqual(["/docs/written"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
