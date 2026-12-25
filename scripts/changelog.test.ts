import { expect, test } from "bun:test";
import { parseChangelog, releaseNotes } from "./changelog.ts";

const FILE = `# Changelog

Intro.

## Unreleased

**New.**

## 1.1.0 (2026-02-01)

**One.**

### A heading

Text.

## 1.0.0 (2026-01-01)

**First.**
`;

test("a stable release gets its own section and nothing of its neighbours", () => {
  expect(releaseNotes(FILE, "1.1.0")).toBe(
    "**One.**\n\n### A heading\n\nText.",
  );
  expect(releaseNotes(FILE, "1.0.0")).toBe("**First.**");
});

test("a stable release without a section fails and says what to do", () => {
  expect(() => releaseNotes(FILE, "1.2.0")).toThrow(
    'Rename "## Unreleased" to "## 1.2.0 (YYYY-MM-DD)"',
  );
});

test("a beta gets the unreleased section, or a line when there is none", () => {
  expect(releaseNotes(FILE, "1.2.0-beta.0")).toContain("**New.**");
  expect(
    releaseNotes("## 1.0.0 (2026-01-01)\n\nFirst.", "1.1.0-beta.0"),
  ).not.toContain("First.");
});

test("a heading or a section that a release could not use is refused", () => {
  for (const [markdown, message] of [
    ["## v1.0.0\n\nText.", "must be"],
    ["## 1.0.0\n\nText.", "must be"],
    ["## unreleased\n\nText.", "must be"],
    ["## 1.0.0 (2026-13-01)\n\nText.", "must be"],
    ["## 1.0.0 (2026-02-30)\n\nText.", "must be"],
    ["## Unreleased\n", "is empty"],
    ["## Unreleased\n\nA.\n\n## Unreleased\n\nB.", "two sections"],
  ] as const)
    expect(() => parseChangelog(markdown)).toThrow(message);
});

// The sections are also GitHub release notes, where a relative link leads nowhere and a bare @name notifies a stranger.
test("CHANGELOG.md is newest first, thanks people in every section, and links in full", async () => {
  const markdown = await Bun.file(
    new URL("../CHANGELOG.md", import.meta.url),
  ).text();
  const releases = parseChangelog(markdown);
  const versions = releases
    .map((release) => release.version)
    .filter((version) => version !== "Unreleased");
  expect(versions).toEqual(versions.toSorted(Bun.semver.order).toReversed());
  expect(
    releases.findIndex(({ version }) => version === "Unreleased"),
  ).toBeLessThan(1);
  for (const { version, body } of releases) {
    expect(`${version}: ${body}`).toContain("\n### Before you upgrade\n");
    expect(`${version}: ${body}`).toContain("\n### Thank you\n");
    const text = body.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
    for (const [, target] of text.matchAll(/\]\(([^)]*)\)/g))
      expect(target).toStartWith("https://");
    expect(text.match(/(?<!\[)@[\w-]+/g)).toBeNull();
  }
});
