import { expect, test } from "bun:test";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import * as Brick from "../src";
import { json, sqliteFixture } from "./crud-helpers";
import { defineActionElsewhere } from "./fixtures/define-elsewhere";

const notes = sqliteTable("rest_notes", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
});
const pages = sqliteTable("crud_public_pages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title"),
});

test("mounts CRUD routes and read helpers without GET collection or PUT aliases", async () => {
  const f = sqliteFixture({ notes }, [
    "create table rest_notes (id text primary key, title text not null)",
  ]);
  Brick.crud(f.service, {
    name: "note",
    table: notes,
    access: "public",
    fields: {
      id: { read: true, create: true, filter: ["eq"] },
      title: { read: true, create: true, update: true, filter: ["contains"] },
    },
  });
  const app = f.app();
  const call = (method: string, path: string, body?: unknown) =>
    json(app, method, `/api/${f.service.name}/note${path}`, body);
  expect(
    await (await call("POST", "", { id: "one", title: "Hello" })).json(),
  ).toEqual({ id: "one", title: "Hello" });
  expect((await call("GET", "/one")).status).toBe(200);
  expect((await call("GET", "")).status).toBe(404);
  expect((await call("PUT", "/one", { title: "Replacement" })).status).toBe(
    404,
  );
  expect(
    (await (await call("POST", "/query", { includeTotal: true })).json()).items,
  ).toEqual([{ id: "one", title: "Hello" }]);
  expect(
    await (
      await call("POST", "/find-one", {
        where: { field: "id", op: "eq", value: "missing" },
      })
    ).json(),
  ).toBeNull();
  expect(await (await call("POST", "/count", {})).json()).toEqual({
    count: 1,
  });
  expect(await (await call("POST", "/exists", {})).json()).toEqual({
    exists: true,
  });
  expect(
    await (await call("PATCH", "/one", { data: { title: "Edited" } })).json(),
  ).toEqual({ id: "one", title: "Edited" });
  expect(await (await call("DELETE", "/one")).json()).toEqual({
    success: true,
  });
  expect((await call("GET", "/one")).status).toBe(404);
});

test("errors answer in 0.16's shape: validation, conflict, not found and denied", async () => {
  const f = sqliteFixture({ notes }, [
    "create table rest_notes (id text primary key, title text not null)",
  ]);
  Brick.crud(f.service, {
    name: "note",
    table: notes,
    access: {
      guard: ({ operation }) =>
        operation === "delete"
          ? Effect.fail(new Brick.Unauthorized({ message: "Sign in" }))
          : Effect.void,
    },
    fields: {
      id: { read: true, create: true },
      title: { read: true, create: true, update: true },
    },
  });
  const app = f.app();
  const base = `/api/${f.service.name}/note`;
  const invalid = await json(app, "POST", base, { id: "one", title: 1 });
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({
    name: "ValidationError",
    code: "VALIDATION_FAILED",
    errors: [{ path: "/title" }],
  });
  const extra = await json(app, "POST", base, {
    id: "one",
    title: "x",
    more: 1,
  });
  expect(extra.status).toBe(400);
  expect(
    (await json(app, "POST", base, { id: "one", title: "x" })).status,
  ).toBe(200);
  const conflict = await json(app, "POST", base, { id: "one", title: "y" });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({
    name: "ActionExecutionError",
    code: "CONFLICT",
    message: "Resource already exists",
  });
  const missing = await json(app, "GET", `${base}/nope`);
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({
    code: "NOT_FOUND",
    message: "Resource not found",
  });
  const denied = await json(app, "DELETE", `${base}/one`);
  expect(denied.status).toBe(401);
  expect(await denied.json()).toMatchObject({ code: "UNAUTHORIZED" });
});

test("numeric ids arrive as path strings and are read as numbers", async () => {
  const f = sqliteFixture({ pages }, [
    "create table crud_public_pages (id integer primary key autoincrement, title text)",
  ]);
  Brick.crud(f.service, {
    name: "page",
    table: pages,
    access: "public",
    fields: {
      id: { read: true },
      title: { read: true, create: true, update: true },
    },
  });
  const app = f.app();
  const base = `/api/${f.service.name}/page`;
  await json(app, "POST", base, { title: "a" });
  expect(await (await json(app, "GET", `${base}/1`)).json()).toEqual({
    id: 1,
    title: "a",
  });
  expect(
    await (
      await json(app, "PATCH", `${base}/1`, { data: { title: "b" } })
    ).json(),
  ).toEqual({ id: 1, title: "b" });
  expect((await json(app, "GET", `${base}/x`)).status).toBe(400);
  expect((await json(app, "DELETE", `${base}/1`)).status).toBe(200);
});

test("crud actions export under public names", () => {
  const f = sqliteFixture({ pages }, []);
  const api: any = Brick.crud(f.service, {
    name: "page",
    table: pages,
    access: "public",
    fields: { id: { read: true }, title: { read: true, create: true } },
  });
  expect(
    f.service
      .listActions()
      .map((action) => action.name)
      .sort(),
  ).toEqual([
    "page.count",
    "page.create",
    "page.delete",
    "page.exists",
    "page.findOne",
    "page.get",
    "page.list",
    "page.update",
  ]);
  expect(api.list.name).toBe("page.list");
  expect(api.list.serviceName).toBe(f.service.name);
  const spec = Brick.generateOpenApiSpec({
    services: [f.service],
    prefix: "/api",
  });
  expect(Object.keys(spec.paths).sort()).toEqual(
    ["", "/count", "/exists", "/find-one", "/query", "/{id}"].map(
      (path) => `/api/${f.service.name}/page${path}`,
    ),
  );
  expect(spec.paths[`/api/${f.service.name}/page`]).toHaveProperty("post");
  expect(spec.paths[`/api/${f.service.name}/page/{id}`]).toHaveProperty("get");
  expect(spec.paths[`/api/${f.service.name}/page/{id}`]).toHaveProperty(
    "patch",
  );
  expect(spec.paths[`/api/${f.service.name}/page/{id}`]).toHaveProperty(
    "delete",
  );
});

test("a resource name is kebab-cased in its routes, and a name repeated in the same file replaces it, in another file is refused", () => {
  const f = sqliteFixture({ pages }, []);
  const options = {
    name: "blogPage",
    table: pages,
    access: "public",
    fields: { id: { read: true } },
  } as const;
  Brick.crud(f.service, options);
  expect(
    f.service.getAction("blogPage.list") &&
      Object.keys(Brick.generateOpenApiSpec({ services: [f.service] }).paths),
  ).toContain(`/api/${f.service.name}/blog-page/query`);
  // The same file again replaces it (a reload); another file may not take the name.
  expect(() => Brick.crud(f.service, options)).not.toThrow();
  expect(() =>
    defineActionElsewhere(f.service, {
      name: "blogPage.list",
      execute: () => Effect.void,
    }),
  ).toThrow("duplicate action");
});

test("operations: false declares nothing", () => {
  const f = sqliteFixture({ pages }, []);
  expect(
    Brick.crud(f.service, {
      name: "page",
      table: pages,
      access: "public",
      fields: { id: { read: true } },
      operations: false,
    }),
  ).toEqual({});
  expect(f.service.listActions()).toEqual([]);
});
