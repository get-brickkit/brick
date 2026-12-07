import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDocsLinks } from "../scripts/check-docs-links";

function check(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "docs-links-"));
  try {
    for (const [file, body] of Object.entries(files)) {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), body);
    }
    return checkDocsLinks(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("links to pages, headings and same-page anchors resolve", () => {
  expect(
    check({
      "(docs)/index.mdx":
        "# Home\n\n[a](/docs/other#log-with-effectlog) [b](#home) [c](/docs/other.md) [d](/docs/other#custom)\n",
      "other.mdx": "## Log with `Effect.log`\n\n### Custom [#custom]\n",
    }),
  ).toEqual([]);
});

test("a missing page or heading names the page, the link and its heading", () => {
  const problems = check({
    "index.mdx":
      '## Start\n\n[a](/docs/other#gone) [b](/docs/nope) [c](#missing) <Card href="/docs/other#also-gone" />\n',
    "other.mdx": "## Real\n",
  });
  expect(problems).toEqual([
    'index.mdx: [/docs/other#gone] under "Start": no heading with id "gone" on /docs/other',
    'index.mdx: [/docs/nope] under "Start": no page at /docs/nope',
    'index.mdx: [#missing] under "Start": no heading with id "missing" on /docs',
    'index.mdx: [/docs/other#also-gone] under "Start": no heading with id "also-gone" on /docs/other',
  ]);
});

test("links to a draft page fail", () => {
  expect(
    check({
      "index.mdx": "[a](/docs/plan)\n",
      "plan.mdx": "---\ntitle: P\ndraft: true\n---\n",
    }),
  ).toEqual([
    'index.mdx: [/docs/plan] under "(top of page)": no page at /docs/plan',
  ]);
});
