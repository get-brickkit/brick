import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** A page whose frontmatter says `draft: true`: planned, with no content yet. */
export function isDraft(file: string): boolean {
  const front = readFileSync(file, "utf8").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  return /^draft:\s*true\s*$/m.test(front?.[1] ?? "");
}

/**
 * The URL path of every docs page under `dir` mapped to its file. The build
 * prerenders these. Like Fumadocs, it leaves `(group)` folders out of the path
 * and serves `index` as its folder. Pages in a root folder such as the API
 * reference are not linked from the other pages, so a crawl would never reach
 * them.
 */
export function docsPageFiles(
  dir: string,
  prefix = "/docs",
): Map<string, string> {
  const pages = new Map<string, string>();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) {
      const group = /^\(.+\)$/.test(entry.name);
      const nested = docsPageFiles(
        file,
        group ? prefix : `${prefix}/${entry.name}`,
      );
      for (const [path, nestedFile] of nested) pages.set(path, nestedFile);
    } else if (entry.name.endsWith(".mdx") && !isDraft(file)) {
      const slug = entry.name.slice(0, -".mdx".length);
      pages.set(slug === "index" ? prefix : `${prefix}/${slug}`, file);
    }
  }
  return pages;
}

/** The URL path of every docs page under `dir`, sorted. */
export function docsPagePaths(dir: string, prefix = "/docs"): string[] {
  return [...docsPageFiles(dir, prefix).keys()].sort();
}
