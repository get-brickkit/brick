import { describe, expect, it } from "bun:test";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

// `@brickkit/core/client` and `/tanstack-query` run in browsers, and the Effect
// rewrite of core carries these files over as they are. Their imports, type
// imports included (they reach the published .d.ts), stay inside src/client.

const SRC = resolve(import.meta.dir, "../src");
const CLIENT = join(SRC, "client");
const ENTRIES = ["client/index.ts", "client/tanstack-query.ts"];
/** The only package the client set may import: a type for the query helpers. */
const ALLOWED_PACKAGES = new Set(["@tanstack/query-core"]);

/** The module specifiers a file's source names, comments and strings aside. */
function specifiers(source: string): string[] {
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'])\/\/.*$/gm, "$1");
  const found = new Set<string>();
  for (const pattern of [
    /\b(?:import|export)\b[^"';]*?\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\bimport\(\s*["']([^"']+)["']\s*\)/g,
  ])
    for (const match of code.matchAll(pattern)) found.add(match[1]!);
  return [...found];
}

interface Closure {
  files: string[];
  packages: string[];
  /** Imports that leave the client set, as `file -> specifier`. */
  outside: string[];
}

/** Walks the imports from `entries`, reading files through `read` (undefined: no such file). */
function closure(
  entries: string[],
  read: (file: string) => string | undefined,
  root = SRC,
  inside = CLIENT,
): Closure {
  const files = new Set<string>();
  const packages = new Set<string>();
  const outside: string[] = [];
  const queue = entries.map((entry) => join(root, entry));
  for (let file = queue.pop(); file; file = queue.pop()) {
    if (files.has(file)) continue;
    files.add(file);
    const source = read(file);
    if (source === undefined) {
      outside.push(`${relative(root, file)} -> (missing)`);
      continue;
    }
    for (const specifier of specifiers(source)) {
      if (!specifier.startsWith(".")) {
        packages.add(specifier);
        continue;
      }
      const base = resolve(dirname(file), specifier);
      const target = [`${base}.ts`, join(base, "index.ts")].find(
        (candidate) => read(candidate) !== undefined,
      );
      if (!target || relative(inside, target).startsWith("..")) {
        outside.push(`${relative(root, file)} -> ${specifier}`);
        continue;
      }
      queue.push(target);
    }
  }
  return {
    files: [...files].map((file) => relative(root, file)).sort(),
    packages: [...packages].sort(),
    outside,
  };
}

const readDisk = (file: string) =>
  existsSync(file) ? readFileSync(file, "utf8") : undefined;

describe("the browser client's import closure", () => {
  it("stays inside src/client and imports no server package", () => {
    const { files, packages, outside } = closure(ENTRIES, readDisk);
    expect(outside).toEqual([]);
    expect(packages.filter((name) => !ALLOWED_PACKAGES.has(name))).toEqual([]);
    // The walk reached the socket client, not only the entries.
    expect(files).toContain("client/socket.ts");
    expect(files.every((file) => file.startsWith("client/"))).toBe(true);
  });

  it("reports a file outside the set and a forbidden package", () => {
    const tree: Record<string, string> = {
      [join(SRC, "client/index.ts")]:
        `import type { Static } from "@sinclair/typebox";
        export { x } from "./a";
        import { y } from "../types";`,
      [join(SRC, "client/a.ts")]: `import("elysia");`,
    };
    const result = closure(["client/index.ts"], (file) => tree[file]);
    expect(result.packages).toEqual(["@sinclair/typebox", "elysia"]);
    expect(result.outside).toEqual(["client/index.ts -> ../types"]);
  });

  it("reads specifiers of every import form and ignores comments", () => {
    expect(
      specifiers(`import a from "a";
        import type { B } from "b";
        import { c,
          d } from "c";
        export * from "e";
        export type { F } from "f";
        import "g";
        const h = await import("h");
        // import z from "z";
        /** import { y } from "y"; */`).sort(),
    ).toEqual(["a", "b", "c", "e", "f", "g", "h"]);
  });
});
