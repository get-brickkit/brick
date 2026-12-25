// CHANGELOG.md as releases. Run directly, it prints the GitHub release notes of a version:
//
//   bun scripts/changelog.ts 0.19.0
//
// www imports this file, so it uses no Node or Bun API outside `import.meta.main`.

export interface Release {
  /** `0.18.3`, or `Unreleased`. */
  readonly version: string;
  /** `2026-12-25`. "Unreleased" has none. */
  readonly date?: string;
  /** The Markdown under the heading. */
  readonly body: string;
}

const HEADING = /^(?:(Unreleased)|(\d+\.\d+\.\d+) \((\d{4}-\d\d-\d\d)\))$/;

/** False for 2026-13-01 and 2026-02-30. */
const isDay = (date: string) => {
  const time = Date.parse(date);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(date);
};

/** Every `## ` section, in the order of the file. Throws for a heading or a section that a release could not use. */
export function parseChangelog(markdown: string): Release[] {
  const releases = markdown
    .split(/^## /m)
    .slice(1)
    .map((section) => {
      const [heading = "", ...lines] = section.split("\n");
      const match = HEADING.exec(heading.trim());
      if (!match || (match[3] && !isDay(match[3])))
        throw new Error(
          `CHANGELOG.md: "## ${heading}" must be "## Unreleased" or "## 1.2.3 (2026-12-31)"`,
        );
      const version = (match[1] ?? match[2])!;
      const body = lines.join("\n").trim();
      if (!body) throw new Error(`CHANGELOG.md: "## ${heading}" is empty`);
      return { version, date: match[3], body };
    });
  const versions = releases.map((release) => release.version);
  const twice = versions.find((v, i) => versions.indexOf(v) !== i);
  if (twice) throw new Error(`CHANGELOG.md has two sections for ${twice}`);
  return releases;
}

/** The release notes of a version. A beta gets "Unreleased" as it stands. A stable version without a section throws. */
export function releaseNotes(markdown: string, version: string): string {
  const releases = parseChangelog(markdown);
  const find = (name: string) =>
    releases.find((release) => release.version === name)?.body;
  if (version.includes("-")) {
    const intro =
      "This is a beta. These are the changes since the last stable release, and they can still change.";
    return `${intro}\n\n${find("Unreleased") ?? "Nothing that you would notice yet."}`;
  }
  const body = find(version);
  if (!body)
    throw new Error(
      `CHANGELOG.md has no section for ${version}. Rename "## Unreleased" to "## ${version} (YYYY-MM-DD)" with the day of the release, read it once more, commit it, and start the release again.`,
    );
  return body;
}

if (import.meta.main) {
  const version = process.argv[2]?.replace(/^v/, "");
  try {
    if (!version)
      throw new Error("usage: bun scripts/changelog.ts <version or tag>");
    const file = Bun.file(new URL("../CHANGELOG.md", import.meta.url));
    console.log(releaseNotes(await file.text(), version));
  } catch (error) {
    // GitHub shows a line that starts with ::error:: at the top of the run.
    const prefix = process.env.GITHUB_ACTIONS ? "::error::" : "";
    console.error(`${prefix}${(error as Error).message}`);
    process.exit(1);
  }
}
