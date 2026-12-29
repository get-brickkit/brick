import { afterEach, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import * as Brick from "../src";
import { useDecoders, type WantedDecoders } from "../src/compiled-schema";

const WANTED = Symbol.for(Brick.GLOBAL_SYMBOL.decodersWanted);
const shared = globalThis as Record<symbol, unknown>;
const dirs: string[] = [];
afterEach(async () => {
  delete shared[WANTED];
  useDecoders(new Map());
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true });
});

const appWith = (max: number, more: Record<string, any> = {}) => {
  const service = Brick.Service("limits");
  service.action({
    name: "get",
    method: "GET",
    path: "/",
    public: true,
    input: Schema.Struct({
      n: Schema.NumberFromString.check(Schema.isLessThanOrEqualTo(max)),
      ...more,
    }),
    output: Schema.Struct({ n: Schema.Number }),
    execute: ({ input }) => Effect.succeed({ n: input.n }),
  });
  const app = Brick.App({ services: [service], requestLogging: false });
  return async (query: string) => {
    const response = await app.fetch(
      new Request(`http://localhost/api/limits?${query}`),
    );
    const { requestId: _, ...body } = await response.json();
    return [response.status, body];
  };
};

/** What `brick build --compile` does with an app: its decoders by hash, and how often each was put in place. */
const build = async (max: number) => {
  const wanted: WantedDecoders = { code: new Map() };
  shared[WANTED] = wanted;
  appWith(max);
  delete shared[WANTED];
  const dir = await mkdtemp(join(tmpdir(), "brick-decoders-"));
  dirs.push(dir);
  const installed: string[] = [];
  const built = new Map<string, (asts: any) => void>();
  for (const [hash, code] of wanted.code) {
    await Bun.write(
      join(dir, `${hash}.js`),
      code.replace(
        /"(effect\/[^"]+)"/,
        (_, name) => `"${Bun.resolveSync(name, import.meta.dir)}"`,
      ),
    );
    const { install } = await import(join(dir, `${hash}.js`));
    built.set(hash, (asts) => {
      installed.push(hash);
      install(asts);
    });
  }
  useDecoders(built);
  return installed;
};

const queries = ["n=3", "n=8", "n=", "n=3&extra=1", "", "n=3&n=4"];

it("an app answers the same with the decoders of its build", async () => {
  const plain = appWith(5);
  const expected = [];
  for (const query of queries) expected.push(await plain(query));
  expect(expected.map(([status]) => status)).toEqual([
    200, 400, 200, 400, 400, 400,
  ]);

  const installed = await build(5);
  const app = appWith(5);
  for (const [at, query] of queries.entries())
    expect(await app(query)).toEqual(expected[at]);
  // One for the query, one for the output.
  expect(installed).toHaveLength(2);
});

it("a schema that changed since the build is the one of the running app", async () => {
  await build(5);
  const limit = appWith(10);
  expect(await limit("n=8")).toEqual([200, { n: 8 }]);
  expect((await limit("n=11"))[0]).toBe(400);

  const installed = await build(5);
  const shape = appWith(5, { name: Schema.String });
  expect((await shape("n=3"))[0]).toBe(400);
  expect(await shape("n=3&name=a")).toEqual([200, { n: 3 }]);
  // Only the output is still the one that was built.
  expect(installed).toHaveLength(1);
});

it("checks with the function written for a schema, and not by walking it", async () => {
  // Walking tries each field of the first member, and so the check that throws. The function stops at `port`.
  const to = Schema.Union([
    Schema.Struct({
      port: Schema.Boolean,
      url: Schema.String.check(
        Schema.makeFilter((url) => new URL(url).protocol === "https:"),
      ),
    }),
    Schema.Struct({ port: Schema.String, url: Schema.String }),
  ]);
  const value = { port: "80", url: "not a url" };
  const service = Brick.Service("written");
  service.action({
    name: "get",
    path: "/",
    public: true,
    input: Schema.Struct({ to }),
    output: Schema.Struct({ to }),
    execute: ({ input }) => Effect.succeed(input),
  });
  const app = Brick.App({ services: [service], requestLogging: false });
  const response = await app.fetch(
    new Request("http://localhost/api/written", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: value }),
    }),
  );
  expect([response.status, await response.json()]).toEqual([
    200,
    { to: value },
  ]);
});
