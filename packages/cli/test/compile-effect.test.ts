import { expect, it } from "bun:test";
import { join } from "node:path";
import { freePort, tempProject, waitFor } from "./helpers";

/**
 * `LIMIT` stands for what only production sets. The build sees no value, so a
 * schema that gets a field from it is not the one the build wrote a decoder for.
 */
const APP = `import * as Brick from "@brickkit/core";
import { AsyncLocalStorage } from "node:async_hooks";
import { Deferred, Effect, Fiber, Schema } from "effect";
const limit = Number(process.env.LIMIT ?? 5);
const late = (process.env.LIMIT ? { late: Schema.optional(Schema.String) } : {}) as { late: Schema.optional<Schema.String> };
const main = Brick.Service("main");
main.action({ name: "limited", method: "GET", path: "/limited", public: true,
  input: Schema.Struct({ n: Schema.NumberFromString.check(Schema.isLessThanOrEqualTo(limit)), tag: Schema.optional(Schema.String.check(Schema.isMaxLength(limit))), ...late }),
  output: Schema.Struct({ n: Schema.Number }),
  execute: ({ input }) => Effect.succeed({ n: input.n }) });
// Only a decoder answers this: one that walks the schema also tries the check that throws.
const to = Schema.Union([
  Schema.Struct({ port: Schema.Boolean, url: Schema.String.check(Schema.makeFilter((url) => new URL(url).protocol === "https:")) }),
  Schema.Struct({ port: Schema.String, url: Schema.String }),
]);
main.action({ name: "written", method: "POST", path: "/written", public: true, input: Schema.Struct({ to, ...late }), output: Schema.Struct({ ok: Schema.Boolean }),
  execute: () => Effect.succeed({ ok: true }) });

// Two fibers of different async contexts wait for each other, so each goes on from the other's stack.
const context = new AsyncLocalStorage<string>();
const see = Effect.sync(() => context.getStore() ?? "none");
const one = (mine: Deferred.Deferred<void>, other: Deferred.Deferred<void>) => Effect.gen(function* () {
  const seen = [yield* see];
  yield* Effect.yieldNow;
  seen.push(yield* see);
  yield* Deferred.succeed(other, undefined);
  yield* Deferred.await(mine);
  seen.push(yield* see);
  yield* Effect.sleep(5);
  seen.push(yield* see);
  yield* Effect.promise(() => Promise.resolve());
  seen.push(yield* see);
  return seen.join("");
});
main.action({ name: "context", method: "GET", path: "/context", public: true, output: Schema.Struct({ seen: Schema.Array(Schema.String) }),
  execute: () => Effect.promise(async () => {
    const a = Deferred.makeUnsafe<void>();
    const b = Deferred.makeUnsafe<void>();
    const first = context.run("A", () => Effect.runFork(one(a, b)));
    const second = context.run("B", () => Effect.runFork(one(b, a)));
    return { seen: await Promise.all([Effect.runPromise(Fiber.join(first)), Effect.runPromise(Fiber.join(second))]) };
  }) });
export default Brick.App({ services: [main], docs: false, requestLogging: false });
`;

const QUERIES = [
  "/api/main/limited?n=3",
  "/api/main/limited?n=8",
  "/api/main/limited?n=11",
  "/api/main/limited?n=",
  "/api/main/limited",
  "/api/main/limited?n=3&tag=far-too-long-a-tag",
  "/api/main/limited?n=3&n=4",
];

/** What `bun` answers, with no build. */
const PLAIN = `import app from "./app";
const answers = [];
for (const query of ${JSON.stringify(QUERIES)}) {
  const response = await app.fetch(new Request("http://localhost" + query));
  const { requestId: _, ...body } = await response.json();
  answers.push([response.status, body]);
}
console.log(JSON.stringify(answers));
process.exit(0);
`;

/** `brick build --compile`, which also prints what Bun says about what it keeps. */
const BUILD = `import { buildApplication } from "../../src/build";
const build = Bun.build;
Bun.build = (async (config: Bun.BuildConfig) => {
  const compile = config.compile && { ...(config.compile as object), explain: ["trim"] };
  const result = await build({ ...config, compile } as Bun.BuildConfig);
  for (const log of result.logs) console.log(log.message);
  return result;
}) as typeof Bun.build;
await buildApplication({ entry: "app.ts", compile: true, ...JSON.parse(process.argv[2]!) });
process.exit(0);
`;

it("a compiled app answers as bun does, and keeps each fiber in its async context", async () => {
  const dir = await tempProject("compile-effect");
  await Bun.write(join(dir, "app.ts"), APP);
  await Bun.write(join(dir, "plain.ts"), PLAIN);
  await Bun.write(join(dir, "build.ts"), BUILD);
  const run = async (args: string[], env: Record<string, string> = {}) => {
    const child = Bun.spawn([process.execPath, ...args], {
      cwd: dir,
      env: { ...process.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ code, err }).toMatchObject({ code: 0 });
    return out;
  };
  const answers = async (options: object) => {
    const report = await run(["build.ts", JSON.stringify(options)]);
    const port = freePort();
    const server = Bun.spawn([join(dir, "dist/brick/server")], {
      cwd: dir,
      env: { PATH: "/usr/bin:/bin", PORT: String(port), LIMIT: "10" },
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      const get = async (query: string) => {
        const response = await fetch(`http://localhost:${port}${query}`);
        const { requestId: _, ...body } = await response.json();
        return [response.status, body];
      };
      await waitFor(() => get("/_health").catch(() => undefined));
      const limited = [];
      for (const query of QUERIES) limited.push(await get(query));
      const [, context] = await get("/api/main/context");
      const { status: written } = await fetch(
        `http://localhost:${port}/api/main/written`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ to: { port: "80", url: "not a url" } }),
        },
      );
      return { report, limited, context, written };
    } finally {
      server.kill();
      await server.exited;
    }
  };
  const plain = JSON.parse(await run(["plain.ts"], { LIMIT: "10" }));
  expect(plain.map(([status]: [number]) => status)).toEqual([
    200, 200, 400, 200, 400, 400, 400,
  ]);
  const context = { seen: ["AAAAA", "BBBBB"] };

  const small = await answers({ trim: { remove: ["brick:telemetry"] } });
  expect(small.limited).toEqual(plain);
  expect(small.context).toEqual(context);
  // With such a line, Bun keeps much that the app cannot reach.
  expect(small.report).toContain("trim:");
  expect(small.report).not.toContain("blocked by");

  const bundled = await answers({ bundle: true });
  expect(bundled.limited).toEqual(plain);
  expect(bundled.context).toEqual(context);

  // With the interpreter, the executable writes the decoder that its build could not.
  const interpreted = await answers({ trim: { allow: ["interpreter"] } });
  expect(interpreted.written).toBe(200);
}, 540_000); // Three compiles, each up to a minute on a slow CI runner.
