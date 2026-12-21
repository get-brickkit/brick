import { expect, test } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import * as Brick from "../src";
import { json, sqliteFixture } from "./crud-helpers";

const notes = sqliteTable("rest_notes", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
});

const options = {
  name: "note",
  table: notes,
  access: "public",
  fields: {
    id: { read: true, create: true, filter: ["eq"] },
    title: { read: true, create: true, update: true },
  },
} as const;
const ddl = [
  "create table rest_notes (id text primary key, title text not null)",
];
const fresh = () => sqliteFixture({ notes }, ddl);

test("bulk operations are off unless enabled, and follow routes", async () => {
  expect("bulkCreate" in Brick.crud(fresh().service, options)).toBe(false);
  const hidden = fresh();
  const api: any = Brick.crud(hidden.service, {
    ...options,
    operations: { bulkCreate: true, bulkUpdate: true, bulkDelete: true },
    routes: { bulkDelete: false },
  });
  const paths = Object.keys(
    Brick.generateOpenApiSpec({ services: [hidden.service] }).paths,
  );
  expect(paths).toContain(`/api/${hidden.service.name}/note/bulk-create`);
  expect(paths).not.toContain(`/api/${hidden.service.name}/note/bulk-delete`);
  // The action is still there for code, and has no route.
  await hidden.run(api.bulkCreate.run({ items: [{ id: "a", title: "A" }] }));
  expect(await hidden.run(api.bulkDelete.run({ ids: ["a"] }))).toEqual({
    count: 1,
  });
  const app = hidden.app();
  const gone = await json(
    app,
    "POST",
    `/api/${hidden.service.name}/note/bulk-delete`,
    { ids: ["a"] },
  );
  expect(gone.status).toBe(404);
});

test("moves a route, to another path or another scope", async () => {
  const f = fresh();
  Brick.crud(f.service, {
    ...options,
    routes: {
      list: { path: "/search" },
      count: { scope: "service", path: "/note-count" },
      exists: { scope: "app", path: "/note-exists" },
    },
  });
  const app = f.app();
  const base = `/api/${f.service.name}`;
  expect((await json(app, "POST", `${base}/note/search`, {})).status).toBe(200);
  expect((await json(app, "POST", `${base}/note/query`, {})).status).toBe(404);
  expect((await json(app, "POST", `${base}/note-count`, {})).status).toBe(200);
  expect((await json(app, "POST", "/api/note-exists", {})).status).toBe(200);
  expect((await json(app, "POST", `${base}/note/count`, {})).status).toBe(404);
  expect(
    Object.keys(Brick.generateOpenApiSpec({ services: [f.service] }).paths),
  ).toEqual(
    expect.arrayContaining([
      `${base}/note/search`,
      `${base}/note-count`,
      "/api/note-exists",
    ]),
  );
});

test("routes: false switches every route off, and the actions stay callable", async () => {
  const f = fresh();
  const api: any = Brick.crud(f.service, { ...options, routes: false });
  expect(await f.run(api.create.run({ id: "one", title: "Hello" }))).toEqual({
    id: "one",
    title: "Hello",
  });
  const app = f.app();
  const gone = await json(app, "POST", `/api/${f.service.name}/note/query`, {});
  expect(gone.status).toBe(404);
  expect(
    Object.keys(Brick.generateOpenApiSpec({ services: [f.service] }).paths),
  ).toEqual([]);
});

test("refuses a route override for an operation that does not exist, or a bad path", () => {
  expect(() =>
    Brick.crud(fresh().service, { ...options, routes: { nothing: false } }),
  ).toThrow("has an override for an unknown route");
  expect(() =>
    Brick.crud(fresh().service, {
      ...options,
      operations: { list: false },
      routes: { list: false },
    }),
  ).toThrow("has an override for an unknown route");
  expect(() =>
    Brick.crud(fresh().service, {
      ...options,
      routes: { list: { path: "search" } },
    }),
  ).toThrow("Invalid plugin route path 'search'");
});

test("two routes may not take the same method and path", () => {
  const f = fresh();
  Brick.crud(f.service, {
    ...options,
    routes: { findOne: { path: "/query" } },
  });
  expect(() => f.app()).toThrow("duplicate plugin route 'POST");
});

test("reports each action as owned by @brickkit/core/crud, with the path of the typed client", () => {
  const f = fresh();
  const api: any = Brick.crud(f.service, options);
  expect(Brick.getPluginActionRoute(api.list)).toEqual({
    path: `/api/${f.service.name}/note/query`,
    method: "POST",
    clientPath: [f.service.name, "note", "list"],
    plugin: "@brickkit/core/crud",
    resource: "note",
  });
  expect(Brick.getPluginActionRoute(api.get)).toMatchObject({
    path: `/api/${f.service.name}/note/:id`,
    method: "GET",
  });
});
