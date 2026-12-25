import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

let runningVersion: string | undefined;
/** The version of this @brickkit/core, read from its package.json; `""` when unknown. */
export function brickVersion(): string {
  if (runningVersion !== undefined) return runningVersion;
  // src/ and dist/ sit one level down, a shared chunk two.
  for (const relative of ["../package.json", "../../package.json"]) {
    try {
      const json = JSON.parse(
        readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8"),
      );
      if (json.name === "@brickkit/core")
        return (runningVersion = json.version);
    } catch {
      // Not there; try the next one.
    }
  }
  // shortcut: a bundle that inlined this package has no package.json; the check then passes.
  return (runningVersion = "");
}

/** What to do about two installed copies of this package. */
export const oneCopyHelp =
  "Install one version of @brickkit/core for the whole app: `bun why @brickkit/core` (or `npm ls @brickkit/core`) shows which package brings each copy.";

type Triple = [number, number, number];
function parseVersion(version: string): Triple {
  const [major = 0, minor = 0, patch = 0] = version
    .replace(/^v/, "")
    .split(/[-+]/)[0]!
    .split(".")
    .map(Number);
  return [major, minor, patch];
}
const compare = (a: Triple, b: Triple) =>
  a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/**
 * Whether `version` is in a semver `range`: `^0.11.0`, `~0.11.2`, `>=0.11.0`,
 * `0.11.x`, `*`, and `||` between alternatives. Prerelease tags are ignored.
 */
export function satisfiesRange(version: string, range: string): boolean {
  const current = parseVersion(version);
  return range.split("||").some((set) =>
    set
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .every((comparator) => {
        const match =
          /^(\^|~|>=|<=|>|<|=)?v?([\dx*]+(?:\.[\dx*]+){0,2})?/i.exec(
            comparator,
          );
        const operator = match?.[1] ?? "";
        const parts = (match?.[2] ?? "*").split(".");
        const wild = parts.findIndex((part) => /^[x*]$/i.test(part));
        const given = wild === -1 ? parts.length : wild;
        const low = parseVersion(parts.slice(0, given).join(".") || "0");
        if (given === 0) return true;
        const cmp = compare(current, low);
        if (operator === ">=") return cmp >= 0;
        // `>0.12` means `>=0.13.0` and `<=0.12` means `<0.13.0`.
        const next: Triple =
          given === 1 ? [low[0] + 1, 0, 0] : [low[0], low[1] + 1, 0];
        if (operator === ">")
          return given < 3 ? compare(current, next) >= 0 : cmp > 0;
        if (operator === "<") return cmp < 0;
        if (operator === "<=")
          return given < 3 ? compare(current, next) < 0 : cmp <= 0;
        let high: Triple;
        if (operator === "^")
          high =
            low[0] > 0 || given === 1
              ? [low[0] + 1, 0, 0]
              : low[1] > 0 || given === 2
                ? [0, low[1] + 1, 0]
                : [0, 0, low[2] + 1];
        else if (operator === "~" || given < 3)
          high = given === 1 ? [low[0] + 1, 0, 0] : [low[0], low[1] + 1, 0];
        else return cmp === 0;
        return cmp >= 0 && compare(current, high) < 0;
      }),
  );
}
