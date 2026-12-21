import { readdirSync } from "node:fs";

/** The URL path of every lesson folder under `dir`, such as `01-first-service` as `/tutorial/first-service`, in lesson order. */
export function tutorialPagePaths(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d+-/.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .map((name) => `/tutorial/${name.replace(/^\d+-/, "")}`);
}
