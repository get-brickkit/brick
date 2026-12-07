import { afterEach, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exampleFolders } from "./check-examples";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

const examplesWith = (folders: Record<string, boolean>) => {
  const root = mkdtempSync(join(tmpdir(), "examples-"));
  roots.push(root);
  for (const [name, hasPackage] of Object.entries(folders)) {
    mkdirSync(join(root, name));
    if (hasPackage) writeFileSync(join(root, name, "package.json"), "{}");
  }
  return root;
};

it("lists the folders that have a package.json, sorted", () => {
  const root = examplesWith({ chat: true, booking: true, notes: false });
  writeFileSync(join(root, "README.md"), "");
  expect(exampleFolders(root)).toEqual(["booking", "chat"]);
});

it("finds no examples when the folder is missing", () => {
  expect(exampleFolders(join(tmpdir(), "no-such-examples-folder"))).toEqual([]);
});
