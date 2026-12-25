import { afterAll, expect, it, spyOn } from "bun:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import * as Brick from "../src";

// Inside the package, so the copy and the bundle resolve its dependencies.
const dir = mkdtempSync(join(import.meta.dir, "../node_modules/.one-core-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const limited = (core: typeof Brick, name: string) => {
  const service = core.Service(name);
  service.action({
    name: "ping",
    method: "GET",
    public: true,
    rateLimit: { per: "ip", max: 10, windowMs: 60_000 },
    execute: () => Effect.succeed("pong"),
  });
  return service;
};
const start = (service: Brick.AnyService) =>
  Brick.App({
    services: [service],
    storage: Brick.Storage({ driver: Brick.memory() }),
    requestLogging: false,
    clientIp: () => "203.0.113.1",
  });

it("says that two copies of core are installed, and only then", async () => {
  cpSync(join(import.meta.dir, "../src"), join(dir, "src"), {
    recursive: true,
  });
  const other: typeof Brick = await import(join(dir, "src/index.ts"));
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    const own = start(limited(Brick, "own"));
    expect((await own.fetch(new Request("http://x/api/own/ping"))).status).toBe(
      200,
    );
    expect(warn).not.toHaveBeenCalled();

    const mixed = start(limited(other, "foreign"));
    expect(warn.mock.calls.join()).toMatch(
      /Two copies of @brickkit\/core are installed.*the service "foreign".*bun why @brickkit\/core/,
    );
    expect(
      (await mixed.fetch(new Request("http://x/api/foreign/ping"))).status,
    ).toBe(500);
    const logged = Bun.inspect([warn.mock.calls, error.mock.calls]);
    expect(logged).toContain("this copy of @brickkit/core did not make it");
    expect(logged).not.toContain("neither its service nor the app has one");
  } finally {
    warn.mockRestore();
    error.mockRestore();
  }
});

it("leaves the SQL dialects out of the bundle of an app with no database", async () => {
  const entry = join(dir, "app.ts");
  writeFileSync(
    entry,
    `import * as Brick from "${join(import.meta.dir, "../src/index.ts")}";
     export default Brick.App({ services: [Brick.Service("a")] });`,
  );
  const built = await Bun.build({
    entrypoints: [entry],
    target: "bun",
    minify: true,
    metafile: true,
    external: ["@effect/sql-*", "drizzle-orm/effect-*"],
  });
  const kept = Object.entries(
    Object.values(built.metafile!.outputs)[0]!.inputs,
  ).filter(
    ([file, { bytesInOutput }]) =>
      /drizzle-orm\/(pg|sqlite)-core\/dialect\./.test(file) &&
      bytesInOutput > 0,
  );
  expect(kept).toEqual([]);
});
