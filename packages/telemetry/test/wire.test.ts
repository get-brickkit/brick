import { expect, it } from "bun:test";
import { join } from "node:path";

const suites = join(import.meta.dir, "../../core/test");

it("the wire suites of core pass with the package in the app", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "test",
      "--timeout",
      "30000",
      "--preload",
      "./setup.ts",
      "--preload",
      "../../telemetry/test/with-package.preload.ts",
      ...["wire", "crud-wire", "resource-wire", "openapi-wire"].map(
        (name) => `./${name}.test.ts`,
      ),
    ],
    { cwd: suites, stdout: "pipe", stderr: "pipe" },
  );
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) console.log(out, err);
  expect(code).toBe(0);
  expect(
    Number(/spans at the collector: (\d+)/.exec(out)?.[1]),
  ).toBeGreaterThan(100);
}, 180_000);
