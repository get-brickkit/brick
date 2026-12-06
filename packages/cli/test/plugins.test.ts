import { beforeEach, expect, it } from "bun:test";
import {
  sqliteTable,
  text,
} from "../../effect/node_modules/drizzle-orm/sqlite-core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "../../effect/node_modules/drizzle-orm";
import { Effect, Schema } from "effect";
import {
  defineService,
  defineDatabase,
  defineResourcePlugin,
  defineServicePlugin,
  resetGlobalRegistry,
  brick,
} from "@brickkit/effect";
import { generateClientContract } from "../src/client-contract";

beforeEach(resetGlobalRegistry);

const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
  Effect.runPromise(effect as Effect.Effect<A, E>);

it("serves configured plugin routes and keeps hidden actions local", async () => {
  const service = defineService("discussion");
  const api = service.use(
    defineServicePlugin({
      name: "example/comments",
      routes: {
        list: false,
        count: { scope: "app", path: "/comments/count" },
      },
      setup({ routes }) {
        const list = routes.action({
          name: "list",
          method: "GET",
          path: "/comments",
          output: Schema.Array(Schema.String),
          execute: () => Effect.succeed(["local comment"]),
        });
        const count = routes.action({
          name: "count",
          method: "GET",
          path: "/comments/count",
          input: Schema.Struct({ minimum: Schema.NumberFromString }),
          output: Schema.Struct({ count: Schema.Number }),
          execute: ({ input }) => Effect.succeed({ count: input.minimum + 1 }),
        });
        routes.endpoint({
          name: "html",
          method: "GET",
          path: "/comments/html",
          handler: () =>
            Effect.succeed(
              new Response("<p>Comments</p>", {
                headers: { "content-type": "text/html" },
              }),
            ),
        });
        return { comments: { list, count } };
      },
    }),
  );
  const app = brick({
    services: [service],
    prefix: "/v2",
    requestLogging: false,
  });
  expect(await run(api.comments.list.run({}))).toEqual(["local comment"]);
  const count = await app.handle(
    new Request("http://localhost/v2/comments/count?minimum=2"),
  );
  expect(count.status).toBe(200);
  expect(await count.json()).toEqual({ count: 3 });
  const html = await app.handle(
    new Request("http://localhost/v2/discussion/comments/html"),
  );
  expect(html.status).toBe(200);
  expect(await html.text()).toBe("<p>Comments</p>");
  for (const path of [
    "/v2/discussion/comments",
    "/v2/discussion/comments/count",
    `/v2/discussion/${api.comments.list.name}`,
  ])
    expect(
      (await app.handle(new Request(`http://localhost${path}`))).status,
    ).toBe(404);
  const spec = await (
    await app.handle(new Request("http://localhost/openapi.json"))
  ).json();
  expect(Object.keys(spec.paths).sort()).toEqual([
    "/v2/comments/count",
    "/v2/discussion/comments/html",
  ]);
  const source = generateClientContract(app);
  expect(source).toContain('"comments"');
  expect(source).toContain('"count"');
  expect(source).not.toContain('"list"');
  expect(source).not.toContain('"html"');
  expect(source).toContain("/v2/comments/count");
});

it("disabling every plugin route also disables raw endpoints", async () => {
  const service = defineService("private");
  const api = service.use(
    defineServicePlugin({
      name: "example/private",
      routes: false,
      setup({ routes }) {
        const value = routes.action({
          name: "value",
          method: "GET",
          path: "/value",
          execute: () => Effect.succeed(42),
        });
        routes.endpoint({
          name: "html",
          method: "GET",
          path: "/html",
          handler: () => Effect.succeed("private"),
        });
        return { value };
      },
    }),
  );
  const app = brick({ services: [service], requestLogging: false });
  expect(await run(api.value.run({}))).toBe(42);
  const spec = await (
    await app.handle(new Request("http://localhost/openapi.json"))
  ).json();
  expect(Object.keys(spec.paths)).toEqual([]);
  expect(app.listEndpoints()).toEqual([]);
  expect(generateClientContract(app)).not.toContain('"value"');
});

it("rejects plugin routes that collide with ordinary actions or endpoints", () => {
  const service = defineService("discussion");
  service.action({
    name: "ordinary",
    method: "GET",
    path: "/comments/:id",
    execute: () => Effect.succeed(1),
  });
  service.use(
    defineServicePlugin({
      name: "example/conflict",
      setup({ routes }) {
        return {
          count: routes.action({
            name: "count",
            method: "GET",
            path: "/comments/:commentId",
            input: Schema.Struct({ commentId: Schema.String }),
            execute: () => Effect.succeed(2),
          }),
        };
      },
    }),
  );
  expect(() => brick({ services: [service] })).toThrow(
    "duplicate plugin route",
  );
});

it("puts independently configured resource plugins in their browser namespaces", async () => {
  const pages = sqliteTable("plugin_pages", { id: text("id").primaryKey() });
  const posts = sqliteTable("plugin_posts", { id: text("id").primaryKey() });
  const dir = mkdtempSync(join(tmpdir(), "brick-plugins-"));
  const database = defineDatabase({
    tables: { pages, posts },
    sqlite: join(dir, "app.db"),
  });
  const service = defineService("content", { database });
  const comments = (count: number) =>
    defineResourcePlugin({
      name: "example/comments",
      setup({ routes }) {
        return {
          comments: {
            count: routes.action({
              name: "count",
              method: "GET",
              path: "/comments/count",
              output: Schema.Struct({ count: Schema.Number }),
              execute: () => Effect.succeed({ count }),
            }),
          },
        };
      },
    });
  service.resource({ name: "page", table: pages }).use(comments(3));
  service.resource({ name: "post", table: posts }).use(comments(7));
  const app = brick({ services: [service], requestLogging: false });
  for (const [resource, count] of [
    ["page", 3],
    ["post", 7],
  ] as const) {
    const response = await app.handle(
      new Request(`http://localhost/api/content/${resource}/comments/count`),
    );
    expect(await response.json()).toEqual({ count });
  }
  const generated = generateClientContract(app);
  const serialized = generated.match(
    /export const contract: AppContract = JSON.parse\((.+)\);/,
  )![1]!;
  const module = { contract: JSON.parse(JSON.parse(serialized)) };
  expect(module.contract.content.page.comments.count.config.path).toBe(
    "/api/content/page/comments/count",
  );
  expect(module.contract.content.post.comments.count.config.path).toBe(
    "/api/content/post/comments/count",
  );
  expect(module.contract.content.comments).toBeUndefined();
  const tables = await run(
    Effect.gen(function* () {
      const db: any = yield* database.Database;
      return yield* db.all(
        sql`SELECT name FROM sqlite_master WHERE type = 'table'`,
      );
    }).pipe(Effect.provide(database.layer)),
  );
  expect(tables).toEqual([]);
  await app.stop();
  rmSync(dir, { recursive: true, force: true });
});

it("rejects raw plugin endpoint collisions during startup and later registration", () => {
  const service = defineService("discussion");
  service.use(
    defineServicePlugin({
      name: "example/endpoint",
      setup({ routes }) {
        routes.endpoint({
          name: "html",
          method: "GET",
          path: "/comments",
          handler: () => Effect.succeed("plugin"),
        });
        return {};
      },
    }),
  );
  expect(() =>
    brick({
      services: [service],
      endpoints: [
        {
          method: "GET",
          path: "/api/discussion/comments",
          handler: () => Effect.succeed("ordinary"),
        },
      ],
    }),
  ).toThrow("duplicate plugin route");
  const app = brick({ services: [service], requestLogging: false });
  expect(() =>
    app.endpoint({
      method: "GET",
      path: "/api/discussion/comments",
      handler: () => Effect.succeed("ordinary"),
    }),
  ).toThrow("duplicate plugin route");
});
