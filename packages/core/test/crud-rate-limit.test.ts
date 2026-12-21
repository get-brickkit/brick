import { expect, test } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import * as Brick from "../src";
import { json, sqliteFixture } from "./crud-helpers";

const notes = sqliteTable("limited_notes", {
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
  "create table limited_notes (id text primary key, title text not null)",
];
const storage = () => Brick.Storage({ driver: Brick.memory() });

test("rateLimit on crud() limits every operation, each counted by itself", async () => {
  const f = sqliteFixture({ notes }, ddl);
  Brick.crud(f.service, {
    ...options,
    rateLimit: { per: () => "k", max: 1, windowMs: 60_000 },
  });
  const app = f.app({ storage: storage() });
  const base = `/api/${f.service.name}/note`;
  const create = (id: string) => json(app, "POST", base, { id, title: id });
  expect((await create("a")).status).toBe(200);
  const refused = await create("b");
  expect(refused.status).toBe(429);
  expect((await refused.json()) as any).toMatchObject({ code: "RATE_LIMITED" });
  // Another operation has its own count.
  expect((await json(app, "POST", `${base}/query`, {})).status).toBe(200);
  expect((await json(app, "POST", `${base}/query`, {})).status).toBe(429);
  expect(
    Object.keys(
      Brick.generateOpenApiSpec({ services: [f.service] }).paths[base].post
        .responses,
    ),
  ).toContain("429");
});

test("rateLimit per operation limits only the operations it names", async () => {
  const f = sqliteFixture({ notes }, ddl);
  Brick.crud(f.service, {
    ...options,
    rateLimit: { create: [{ per: () => "k", max: 1, windowMs: 60_000 }] },
  });
  const app = f.app({ storage: storage() });
  const base = `/api/${f.service.name}/note`;
  const create = (id: string) => json(app, "POST", base, { id, title: id });
  expect((await create("a")).status).toBe(200);
  expect((await create("b")).status).toBe(429);
  for (let call = 0; call < 3; call++)
    expect((await json(app, "POST", `${base}/query`, {})).status).toBe(200);
});

test("rateLimit per operation refuses a name that is not an operation", () => {
  const f = sqliteFixture({ notes }, ddl);
  expect(() =>
    Brick.crud(f.service, {
      ...options,
      rateLimit: { make: { per: "ip", max: 1, windowMs: 1000 } } as never,
    }),
  ).toThrow("unknown operation");
});

test("rateLimit refuses an empty map, as it refuses an empty list", () => {
  const f = sqliteFixture({ notes }, ddl);
  expect(() => Brick.crud(f.service, { ...options, rateLimit: {} })).toThrow(
    /rateLimit/,
  );
  expect(() => Brick.crud(f.service, { ...options, rateLimit: [] })).toThrow();
});
