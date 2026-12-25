/** Reads bun.lock, and says which of its packages reach the users of Brick. */
type Dependencies = Record<string, string>;
type Needs = {
  dependencies?: Dependencies;
  optionalDependencies?: Dependencies;
  peerDependencies?: Dependencies;
  optionalPeers?: string[];
};
type Workspace = Needs & { name: string; devDependencies?: Dependencies };
/** `[id, registry, needs, checksum]` from the registry, `[id, needs, checksum]` from an address, `[id]` of ours. */
export type Entry = [id: string, ...rest: unknown[]];
export type Lock = {
  workspaces?: Record<string, Workspace>;
  packages?: Record<string, Entry>;
};

/**
 * Where a package ends up. `published`: npm installs it with a package of ours, as a dependency or a peer. `build`: a
 * package of ours is built or tested with it, and the dashboard of the CLI carries code of some of them. `tooling`:
 * only the site, the examples and the scripts use it.
 */
export type Reach = "published" | "build" | "tooling";

export const parseLock = (text: string) => Bun.JSONC.parse(text) as Lock;

export function splitId(id: string) {
  const at = id.indexOf("@", 1);
  return { name: id.slice(0, at), version: id.slice(at + 1) };
}

/**
 * Whether the range of an advisory holds `version`. `Bun.semver.satisfies` says no for a prerelease that the range does
 * not name, and Brick peers on some: here 1.0.0-rc.6 is in <1.0.1. A range this cannot read holds every version.
 */
export function inRange(version: string, range: string): boolean {
  // "1.0.0 - 1.2.3" would read as two versions.
  if (/\s-\s/.test(range)) return true;
  return range.split("||").some((part) =>
    part
      .replace(/([<>=])\s+/g, "$1")
      .trim()
      .split(/[\s,]+/)
      .every((comparator) => {
        const read = /^([<>]=?|=)?v?(\d+)(\.\d+)?(\.\d+)?([-+]\S+)?$/.exec(
          comparator,
        );
        if (!read) return true;
        const [, operator = "=", major, minor, patch, rest = ""] = read;
        const bound = `${major}${minor ?? ".0"}${patch ?? ".0"}${rest}`;
        // "1.2" alone, "<=1.2" and ">1.2" stand for more than the version 1.2.0.
        if (!patch && operator !== "<" && operator !== ">=") return true;
        const order = Bun.semver.order(version, bound);
        if (operator === "<") return order < 0;
        if (operator === "<=") return order <= 0;
        if (operator === ">") return order > 0;
        if (operator === ">=") return order >= 0;
        return order === 0;
      }),
  );
}

export const isOurs = (id: string) =>
  splitId(id).version.startsWith("workspace:");

/** The key of `name` for the package at `from`: the nearest one, as node_modules folders would nest it. */
function resolve(
  packages: Record<string, Entry>,
  from: string,
  name: string,
): string | undefined {
  const path = from.match(/@[^/]+\/[^/]+|[^/]+/g) ?? [];
  for (let depth = path.length; depth >= 0; depth--) {
    const key = [...path.slice(0, depth), name].join("/");
    if (packages[key]) return key;
  }
}

/** The packages of the lockfile that are not ours, by id, each with the closest reach it has to a user. */
export function reaches({ packages = {}, workspaces = {} }: Lock) {
  const folders = Object.entries(workspaces).filter(([path]) =>
    path.startsWith("packages/"),
  );
  const names = (needs: Needs, peers: "all" | "required") => [
    ...Object.keys(needs.dependencies ?? {}),
    ...Object.keys(needs.optionalDependencies ?? {}),
    ...Object.keys(needs.peerDependencies ?? {}).filter(
      (name) => peers === "all" || !needs.optionalPeers?.includes(name),
    ),
  ];
  const found = new Map<string, Reach>();
  const walk = (reach: Reach, start: [from: string, name: string][]) => {
    const seen = new Set<string>();
    const queue = start;
    for (let next = queue.pop(); next; next = queue.pop()) {
      const key = resolve(packages, ...next);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const [id, ...rest] = packages[key]!;
      // The needs of a package of ours start their own walk.
      if (isOurs(id)) continue;
      if (!found.has(id)) found.set(id, reach);
      const needs = rest.find((part) => typeof part === "object") as Needs;
      for (const name of names(needs ?? {}, "required"))
        queue.push([key, name]);
    }
  };
  walk(
    "published",
    folders.flatMap(([, own]) =>
      names(own, "all").map((name): [string, string] => [own.name, name]),
    ),
  );
  walk(
    "build",
    folders.flatMap(([, own]) =>
      Object.keys(own.devDependencies ?? {}).map((name): [string, string] => [
        own.name,
        name,
      ]),
    ),
  );
  for (const [id] of Object.values(packages))
    if (!isOurs(id) && !found.has(id)) found.set(id, "tooling");
  return found;
}
