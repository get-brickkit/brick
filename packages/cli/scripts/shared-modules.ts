import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/*
 * The modules the dashboard hands to a project's own code (its extension and
 * docs components) so there is one copy of Effect and Effect UI on the page:
 * every public module of `effect`, `@effect/ui` and `@effect/ui-kit`. The
 * build writes each as an entry (`effect--_schema.js`) and lists them in
 * `dashboard-dist/modules.json`, which the shell's import map and the
 * extension bundler read.
 */

const require = createRequire(import.meta.url);

/** `effect` subpath groups beyond its top-level modules. */
const EFFECT_GROUPS = ["http", "reactivity", "schema", "observability"];

function modulesIn(directory: string, prefix: string, deep: boolean): string[] {
  const found: string[] = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) {
      if (deep && name !== "internal" && name !== "testing")
        found.push(...modulesIn(path, `${prefix}${name}/`, deep));
      continue;
    }
    const match = /^(.+?)(?<!\.d)\.(?:js|ts)$/.exec(name);
    if (!match || match[1] === "index") continue;
    found.push(`${prefix}${match[1]}`);
  }
  return found;
}

/** A package's JavaScript entries by specifier, from its `exports` map: `@ui-sdk/web`, `@ui-sdk/web/dialog`. */
function uiSdkEntries(name: string): string[] {
  const manifest = JSON.parse(
    readFileSync(require.resolve(`${name}/package.json`), "utf8"),
  ) as { exports: Record<string, unknown> };
  return Object.entries(manifest.exports)
    .filter(
      ([key, target]) =>
        // Entries only: no manifest, stylesheet, or test helpers.
        typeof target === "object" &&
        key !== "./package.json" &&
        key !== "./testing",
    )
    .map(([key]) => (key === "." ? name : `${name}/${key.slice(2)}`));
}

export interface SharedModule {
  /** What a project imports: `effect/Schema`. */
  specifier: string;
  /** The module's file in the package. */
  path: string;
  /** The file the dashboard build writes: `effect--_schema.js`. */
  file: string;
}

const entry = (specifier: string, path: string): SharedModule => ({
  specifier,
  path,
  // An uppercase letter becomes `_` and its lowercase, so `effect/Schema` and
  // `effect/schema` stay two files on a case-insensitive filesystem.
  file: `${specifier
    .replace(/^@/, "")
    .replaceAll("/", "--")
    .replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)}.js`,
});

export function sharedModules(): SharedModule[] {
  const modules: SharedModule[] = [];
  const add = (specifier: string) =>
    modules.push(entry(specifier, require.resolve(specifier)));

  add("effect");
  const effectDist = dirname(require.resolve("effect"));
  for (const name of modulesIn(effectDist, "", false)) add(`effect/${name}`);
  for (const group of EFFECT_GROUPS) {
    add(`effect/${group}`);
    for (const name of modulesIn(join(effectDist, group), `${group}/`, false))
      add(`effect/${name}`);
  }

  add("@effect/ui");
  const uiDist = dirname(require.resolve("@effect/ui"));
  for (const name of modulesIn(uiDist, "", true)) {
    // `html/index` is the package's `./html` export.
    add(`@effect/ui/${name}`);
  }
  add("@effect/ui/html");

  add("@effect/ui-kit");
  const kitDist = dirname(require.resolve("@effect/ui-kit"));
  for (const name of modulesIn(kitDist, "", false))
    add(`@effect/ui-kit/${name}`);

  // UI SDK's web components: each entry defines its elements when imported,
  // and an element can only be defined once, so a second copy in an extension
  // would throw. Every public entry is the page's own.
  for (const name of ["@ui-sdk/web", "@ui-sdk/core"])
    for (const specifier of uiSdkEntries(name)) add(specifier);

  const seen = new Set<string>();
  return modules.filter((module) => {
    if (seen.has(module.specifier)) return false;
    seen.add(module.specifier);
    return true;
  });
}
