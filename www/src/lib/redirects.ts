// Old URL to new URL, one hop, for every page that moved, merged or went away.
// Adding a page needs nothing here. Moving or deleting one adds its old URL, and a
// URL that becomes a live page again leaves: test/redirects.test.ts checks both.

// The generated API reference moved from /docs/api-reference to /docs/reference/api.
// Pages that no longer exist there (crud, core-pg, core-workflow) go to its index.
export const apiReference = [
  "core",
  "core-client",
  "alchemy-cloudflare",
  "core-host",
  "core-tanstack-query",
  "core-testing",
  "cli",
  "cli-config",
  "cli-production-dashboard",
  "cli-dashboard",
  "cli-vite",
  "cli-dev-reporter",
  "cli-lint-eslint",
  "cli-lint-oxlint",
];

// The blog restarted with 0.17. Posts from earlier versions are gone.
export const removedPosts = [
  "brick-v0-12-0",
  "brick-v0-16-0",
  "brickkit-v0-11-0",
  "brickkit-v0-2-0",
  "build-a-rest-api-with-brick",
  "build-a-typed-api-with-brickkit",
  "durable-workflows-with-brick-events",
  "full-stack-with-the-brick-typed-client",
  "monitor-your-app-with-the-brick-dev-dashboard",
];

export const redirects: Record<string, string> = {
  ...Object.fromEntries(removedPosts.map((slug) => [`/blog/${slug}`, "/blog"])),
  "/manifesto": "/",
  "/docs/api-reference": "/docs/reference/api",
  "/docs/api-reference/crud": "/docs/reference/api",
  "/docs/api-reference/core-pg": "/docs/reference/api",
  "/docs/api-reference/core-workflow": "/docs/reference/api",
  "/docs/reference/context-api": "/docs/reference/wire-format",
  ...Object.fromEntries(
    apiReference.map((slug) => [
      `/docs/api-reference/${slug}`,
      `/docs/reference/api/${slug}`,
    ]),
  ),
  "/benchmarks": "/docs",
  "/docs/access-control": "/docs/guards",
  "/docs/benchmarking": "/docs",
  "/docs/brick-cli": "/docs/cli",
  "/docs/brick-cli/build": "/docs/cli/build",
  "/docs/brick-cli/config": "/docs/cli/config",
  "/docs/brick-cli/db": "/docs/cli/db",
  "/docs/brick-cli/dev-and-start": "/docs/cli/dev",
  "/docs/brick-cli/gen": "/docs/cli/gen",
  "/docs/brick-cli/generate": "/docs/cli/gen",
  "/docs/brick-cli/info": "/docs/cli/info",
  "/docs/brick-cli/lint": "/docs/cli/lint",
  "/docs/brick-cli/migrate": "/docs/database",
  "/docs/brick-cli/schema-dump": "/docs/cli/info",
  "/docs/child-tables": "/docs/relations",
  "/docs/codegen": "/docs/input-and-output",
  "/docs/commands": "/docs/resources-and-crud",
  "/docs/context": "/docs/layers-and-dependencies",
  "/docs/contributing/benchmarking": "/docs",
  "/docs/dashboard-extensions": "/docs/dashboard/build-an-extension",
  "/docs/dependencies": "/docs/layers-and-dependencies",
  "/docs/effect": "/docs/services-and-actions",
  "/docs/effect-runtime": "/docs/services-and-actions",
  "/docs/effect-setup": "/docs/services-and-actions",
  "/docs/events": "/docs/events-and-listeners",
  "/docs/files": "/docs/files-and-storage",
  "/docs/getting-started": "/docs/quickstart",
  "/docs/hooks": "/docs/resources-and-crud",
  "/docs/migrate-dashboard-extension": "/docs/upgrade-from-0-16",
  "/docs/migrate-to-effect": "/docs/upgrade-from-0-16",
  "/docs/plugins/audit": "/docs/guides/change-history",
  "/docs/plugins/comments": "/docs/guides/comments",
  "/docs/resource-lifecycle": "/docs/resources-and-crud",
  "/docs/resources": "/docs/resources-and-crud",
  "/docs/routes": "/docs/routes-and-http",
  "/docs/singletons": "/docs/relations",
  "/docs/storage": "/docs/files-and-storage",
  "/docs/tanstack-query": "/docs/client/tanstack-query",
  "/docs/tools": "/docs/tools-and-mcp",
  "/docs/type-inference": "/docs/input-and-output",
  "/docs/typed-client": "/docs/client",
  "/docs/validate-hook": "/docs/errors",
  "/docs/validation-and-errors": "/docs/errors",
  "/docs/why-brick": "/docs",
};

export function redirectFor(path: string): string | undefined {
  const md = path.endsWith(".md");
  const target = redirects[md ? path.slice(0, -3) : path];
  return target && (md ? `${target}.md` : target);
}

export function canonicalRedirect(pathname: string): string | undefined {
  // A browser reads `//evil.com` and `/\evil.com` in Location as another site.
  const local = pathname.replace(/^[/\\]+/, "/");
  const slashless = local.length > 1 ? local.replace(/\/+$/, "") : local;
  const target =
    redirectFor(slashless) ?? (slashless === pathname ? undefined : slashless);
  if (!target || target === pathname) return undefined;
  return target;
}
