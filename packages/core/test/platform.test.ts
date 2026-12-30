import { expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ListeningServer } from "../src/server";
import { serve as serveOnNeither } from "../src/platform/web";

// A double of what `listen` returns needs no more than this: `typecheck` holds it.
const double: ListeningServer = { port: 1, url: new URL("http://localhost/") };

const packages = join(import.meta.dir, "../..");

test("`Bun` is named only in platform/bun.ts, and in what does not run on Node yet", async () => {
  const named: string[] = [];
  for (const name of [
    "core",
    "files",
    "schedules",
    "sockets",
    "telemetry",
    "webhooks",
    "workflows",
  ]) {
    const src = join(packages, name, "src");
    for await (const file of new Bun.Glob("**/*.{ts,tsx}").scan(src)) {
      const code = (await Bun.file(join(src, file)).text())
        .split("\n")
        .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
        .join("\n");
      if (/(?<![\w."'`])Bun\.\w|typeof Bun\b/.test(code))
        named.push(`${name}/${file}`);
    }
  }
  // It only shrinks: a new use of Bun belongs in `platform/bun.ts`.
  expect(named.sort()).toEqual([
    "core/platform/bun.ts",
    "core/static.ts",
    "core/storage.ts",
    "files/file-storage.ts",
    "sockets/socket-redis.ts",
  ]);
});

/** The built package, bundled as a tool that targets `target` with `conditions` bundles it. */
async function bundle(target: "bun" | "browser", conditions: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "brick-platform-"));
  try {
    const entry = join(dir, "entry.js");
    writeFileSync(
      entry,
      `import * as Brick from ${JSON.stringify(join(packages, "core/dist/index.js"))};
Brick.App({ services: [] }).listen(0);`,
    );
    // Not the repository's `paths`, which map `#brick-platform` to a source.
    writeFileSync(join(dir, "tsconfig.json"), "{}");
    const built = await Bun.build({
      entrypoints: [entry],
      target,
      conditions,
      tsconfig: join(dir, "tsconfig.json"),
      external: ["node:*", "bun:*"],
    });
    expect(built.success).toBe(true);
    return (await Promise.all(built.outputs.map((out) => out.text()))).join("");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a bundle for workerd holds no server", async () => {
  const code = await bundle("browser", ["workerd"]);
  expect(code).toContain("this runtime has no server of its own");
  expect(code).not.toContain("node:http");
  expect(code).not.toContain("@effect/platform-node");
});

test("a Bun bundle holds no code of the Node server", async () => {
  const code = await bundle("bun");
  expect(code).toContain("Bun.serve({");
  expect(code).not.toContain("this runtime has no server of its own");
  expect(code).not.toContain("@effect/platform-node");
  expect(code).not.toContain("maxRequestBodySize");
});

test("a bundle that names neither Bun nor Node still serves on Bun", async () => {
  const server = serveOnNeither(
    { fetch: () => new Response("served"), sockets: undefined },
    { port: 0 },
  );
  expect(await (await fetch(server.url)).text()).toBe("served");
  await server.stop(true);
  expect(double.port).toBe(1);
});

test("an app bundles for Node without @effect/platform-node", async () => {
  // As it is installed where no peer that is optional was asked for.
  const dir = mkdtempSync(join(tmpdir(), "brick-bundle-"));
  try {
    const modules = join(dir, "node_modules");
    const core = join(modules, "@brickkit/core");
    mkdirSync(core, { recursive: true });
    for (const part of ["dist", "package.json"])
      cpSync(join(packages, "core", part), join(core, part), {
        recursive: true,
      });
    for (const name of ["effect", "drizzle-orm"])
      symlinkSync(
        join(packages, "core/node_modules", name),
        join(modules, name),
      );
    const entry = join(dir, "entry.js");
    writeFileSync(
      entry,
      `import * as Brick from "@brickkit/core";
export default Brick.App({ services: [] }).fetch;`,
    );
    writeFileSync(join(dir, "tsconfig.json"), "{}");
    const built = await Bun.build({
      entrypoints: [entry],
      target: "node",
      tsconfig: join(dir, "tsconfig.json"),
      external: ["bun:*"],
      throw: false,
    });
    expect(built.logs.map(String).join("\n")).not.toContain(
      "@effect/platform-node",
    );
    expect(built.success).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
