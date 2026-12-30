import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { docsPagePaths } from "../scripts/docs-pages";
import { ENTRY_POINTS } from "../scripts/api-reference/entries";
import redirectMiddleware from "../server/redirects";
import {
  apiReference,
  canonicalRedirect,
  redirectFor,
  redirects,
  removedPosts,
} from "../src/lib/redirects";

const pages = new Set(
  docsPagePaths(fileURLToPath(new URL("../content/docs", import.meta.url))),
);

// What `git ls-files www/content/docs` listed at the merge base of the docs
// rewrite, as URLs the way Fumadocs serves them.
const oldPaths = readFileSync(
  new URL("./fixtures/docs-before-rewrite.txt", import.meta.url),
  "utf8",
)
  .split("\n")
  .filter(Boolean)
  .map(
    (file) =>
      "/docs/" +
      file
        .replace(/\.mdx$/, "")
        .replace(/^\(.+?\)\//, "")
        .replace(/(^|\/)index$/, ""),
  )
  .map((path) => path.replace(/\/$/, ""));

test("every redirect lands on a live docs page in one hop", () => {
  for (const [from, to] of Object.entries(redirects)) {
    expect(pages.has(from)).toBe(false);
    // The API reference is generated, so it is not on disk until `api:generate`.
    if (to.startsWith("/docs") && !to.startsWith("/docs/reference/api"))
      expect(pages.has(to)).toBe(true);
  }
});

test("every page the docs had before the rewrite still resolves", () => {
  expect(oldPaths.length).toBeGreaterThan(50);
  for (const path of oldPaths) {
    const target = redirectFor(path) ?? path;
    expect(pages.has(target)).toBe(true);
    // The markdown twin follows the page.
    expect(redirectFor(`${path}.md`)).toBe(
      redirectFor(path) ? `${redirectFor(path)}.md` : undefined,
    );
  }
});

test("every generated API reference page keeps a redirect from its old URL", () => {
  expect([...apiReference].sort()).toEqual(
    // An entry point added since the move has no old URL.
    ENTRY_POINTS.map((entry) => entry.slug)
      .filter(
        (slug) =>
          ![
            "core-node",
            "files",
            "schedules",
            "sockets",
            "telemetry",
            "webhooks",
            "workflows",
          ].includes(slug),
      )
      .sort(),
  );
  for (const slug of apiReference)
    expect(redirectFor(`/docs/api-reference/${slug}`)).toBe(
      `/docs/reference/api/${slug}`,
    );
  expect(redirectFor("/docs/api-reference/core-pg")).toBe(
    "/docs/reference/api",
  );
});

test("removed blog posts redirect to the blog index", () => {
  for (const slug of removedPosts)
    expect(redirectFor(`/blog/${slug}`)).toBe("/blog");
});

test("markdown twins follow their page", () => {
  expect(redirectFor("/docs/tools.md")).toBe("/docs/tools-and-mcp.md");
  expect(redirectFor("/docs/tools")).toBe("/docs/tools-and-mcp");
  expect(redirectFor("/docs/quickstart")).toBeUndefined();
});

test("a redirect never leaves the site", () => {
  const locationOf = (path: string) => {
    const url = new URL(`https://www.brickkit.dev${path}`);
    const location = redirectMiddleware({ url })?.headers.get("location");
    return location ? new URL(location, url).href : undefined;
  };
  for (const path of [
    "//evil.com/",
    "/\\evil.com/",
    "///evil.com//",
    "/x/..//evil.com/",
  ])
    expect(locationOf(path)).toBe("https://www.brickkit.dev/evil.com");
  expect(canonicalRedirect("/\\evil.com/")).toBe("/evil.com");
  expect(locationOf("//docs/tools/?q=1")).toBe(
    "https://www.brickkit.dev/docs/tools-and-mcp?q=1",
  );
  expect(locationOf("/")).toBeUndefined();
  expect(locationOf("//")).toBe("https://www.brickkit.dev/");
  expect(locationOf("/docs/quickstart/")).toBe(
    "https://www.brickkit.dev/docs/quickstart",
  );
});
