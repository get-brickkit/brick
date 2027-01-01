import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { notBuilt } from "./require-build";

test("names the packages that are not built", () => {
  const root = mkdtempSync(join(tmpdir(), "brick-require-build-"));
  try {
    for (const name of ["built", "half", "fresh"]) {
      const dir = join(root, "packages", name);
      mkdirSync(join(dir, "dist"), { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name,
          exports: {
            ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
            "./package.json": "./package.json",
          },
        }),
      );
    }
    for (const file of ["built/dist/index.js", "built/dist/index.d.ts"])
      writeFileSync(join(root, "packages", file), "");
    writeFileSync(join(root, "packages/half/dist/index.js"), "");
    expect(notBuilt(root)).toEqual(["fresh", "half"]);
  } finally {
    rmSync(root, { recursive: true });
  }
});
