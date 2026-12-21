import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Context, Effect, Option, Schema } from "effect";
import * as Brick from "../src";
import { defineAction } from "../src";
import { defineActionElsewhere } from "./fixtures/define-elsewhere";
import { get, postJson, track } from "./helpers";

const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
  Effect.runPromise(effect as Effect.Effect<A, E>);

class Actor extends Context.Service<Actor, { id: string }>()("test/Actor") {}
// Everyone is alice; the identity is what a rate limit per "actor" and the audit log need.
const Alice = Brick.Middleware({
  provides: Actor,
  resolve: () => Effect.succeed({ id: "alice" }),
  identity: (actor) => ({ id: actor.id }),
});

class PageGone extends Schema.TaggedError<PageGone>()(
  "PageGone",
  { message: Schema.String },
  { httpApiStatus: 410 },
) {}

describe("defineAction", () => {
  const getPage = defineAction({
    name: "getPage",
    method: "GET",
    input: Schema.Struct({ id: Schema.String }),
    output: Schema.Struct({
      id: Schema.String,
      owner: Schema.NullOr(Schema.String),
    }),
    errors: [PageGone],
    execute: function* ({ input }) {
      if (input.id === "gone")
        return yield* new PageGone({ message: "That page was removed" });
      const actor = yield* Effect.serviceOption(Actor);
      return {
        id: input.id,
        owner: Option.isSome(actor) ? actor.value.id : null,
      };
    },
  });

  it("runs on its own, with a bare ctx", async () => {
    expect(await run(getPage.run({ id: "p1" }))).toEqual({
      id: "p1",
      owner: null,
    });
    expect(
      await run(
        Effect.provideService(getPage.run({ id: "p1" }), Actor, { id: "u" }),
      ),
    ).toEqual({
      id: "p1",
      owner: "u",
    });
    expect(
      Brick.toWireError(
        await Effect.runPromise(Effect.flip(getPage.run({ id: "gone" }))),
      ),
    ).toMatchObject({
      code: "PAGE_GONE",
      status: 410,
    });
  });

  it("takes the service's middleware once registered, and is served", async () => {
    const pages = Brick.Service("pages", { middleware: [Alice] });
    const owned = defineAction({
      name: "owned",
      output: Schema.String,
      execute: function* () {
        return `page:${(yield* Actor).id}`;
      },
    });
    pages.action(owned);
    pages.action(getPage);
    expect(owned.serviceName).toBe("pages");
    expect(await run(owned.run())).toBe("page:alice");
    const app = track(Brick.App({ services: [pages], requestLogging: false }));
    expect(await (await postJson(app, "/api/pages/owned")).text()).toBe(
      "page:alice",
    );
    expect(await (await get(app, "/api/pages/get-page?id=p")).json()).toEqual({
      id: "p",
      owner: "alice",
    });
    expect((await get(app, "/api/pages/get-page?id=gone")).status).toBe(410);
  });

  it("checks what depends on the service when it is registered", () => {
    const limited = defineAction({
      name: "limited",
      rateLimit: { max: 1, windowMs: 1000, per: "actor" },
      execute: () => Effect.succeed("ok"),
    });
    expect(() => Brick.Service("anonymous").action(limited)).toThrow(
      'limits per "actor", but no middleware of the service declares an identity',
    );
    const signed = Brick.Service("signed", {
      middleware: [Alice],
      storage: Brick.Storage({ driver: Brick.memory() }),
    });
    expect(() => signed.action(limited)).not.toThrow();
  });

  it("belongs to one service", () => {
    const shared = defineAction({
      name: "shared",
      execute: () => Effect.succeed(1),
    });
    Brick.Service("one").action(shared);
    expect(() => Brick.Service("two").action(shared)).toThrow(
      "Action 'shared' is already registered on service 'one'",
    );
  });
});

describe("defineAction, bound late", () => {
  it("audits an action that ran before a service took it", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "standalone-")), "db.sqlite");
    const sqlite = new Database(file);
    sqlite.run(
      "create table brick_audit (seq integer primary key autoincrement, id text not null unique, at integer not null, service text not null, action text not null, resource text, record_id text, actor_id text, actor_label text, tenant text, trace_id text, request_id text, meta text)",
    );
    const database = Brick.Database("notes", {
      tables: {
        notes: sqliteTable("notes", { id: text("id").primaryKey() }),
        auditLog: Brick.auditTable("sqlite"),
      },
      sqlite: file,
    });
    const service = Brick.Service("notes", {
      database,
      middleware: [Alice],
    });
    const poke = defineAction({
      name: "poke",
      output: Schema.String,
      execute: () => Effect.succeed("ok"),
    });
    await run(poke.run());
    service.action(poke);
    await run(Effect.provide(poke.run(), database.layer));
    expect(
      sqlite.query("select action, service from brick_audit").all(),
    ).toEqual([{ action: "poke", service: "notes" }]);
  });

  it("does not keep the name of an action another service refused", () => {
    const poke = defineAction({
      name: "poke",
      execute: () => Effect.succeed(1),
    });
    Brick.Service("holder").action(poke);
    const other = Brick.Service("other");
    expect(() => other.action(poke)).toThrow("already registered");
    expect(() =>
      defineActionElsewhere(other, {
        name: "poke",
        execute: () => Effect.succeed(2),
      }),
    ).not.toThrow();
  });
});

describe("action routes", () => {
  it("says where an action is served", () => {
    const service = Brick.Service("records");
    const plain = service.action({
      name: "getDocument",
      execute: () => Effect.succeed(1),
    });
    const custom = service.action({
      name: "byName",
      method: "GET",
      path: "/documents/:name",
      input: Schema.Struct({ name: Schema.String }),
      execute: () => Effect.succeed(1),
    });
    const root = service.action({
      name: "root",
      path: "/",
      execute: () => Effect.succeed(1),
    });
    expect(Brick.getActionRoute(plain)).toEqual({
      method: "POST",
      path: "/api/records/get-document",
    });
    expect(Brick.getActionRoute(custom, "/v2")).toEqual({
      method: "GET",
      path: "/v2/records/documents/:name",
    });
    expect(Brick.getActionRoute(root)).toEqual({
      method: "POST",
      path: "/api/records",
    });
  });

  it("follows a plugin's route, and false when it is switched off", () => {
    const service = Brick.Service("pages");
    const greeting = (hello: false | object = {}) =>
      Brick.ServicePlugin({
        name: "greeting",
        routes: { hello },
        setup({ routes }) {
          return {
            hello: routes.action({
              name: "hello",
              method: "GET",
              path: "/hello",
              execute: () => Effect.succeed("hi"),
            }),
          };
        },
      });
    const api = service.use(greeting());
    expect(Brick.getActionRoute(api.hello)).toEqual({
      method: "GET",
      path: "/api/pages/hello",
    });
    expect(Brick.actionOwners(api.hello)).toEqual({ plugin: "greeting" });
    const off = Brick.Service("off").use(greeting(false));
    expect(Brick.getActionRoute(off.hello)).toBe(false);
    expect(
      Brick.actionOwners(
        Brick.Service("x").action({
          name: "a",
          execute: () => Effect.succeed(1),
        }),
      ),
    ).toEqual({});
  });
});

describe("action access", () => {
  const service = Brick.Service("secure");
  const open = service.action({
    name: "open",
    execute: () => Effect.succeed(1),
  });
  const guarded = service.action({
    name: "guarded",
    guard: () => Effect.void,
    execute: () => Effect.succeed(1),
  });

  it("reads the action's own guard", () => {
    expect(Brick.getActionAccess(open)).toEqual({
      hasAuthorize: false,
      hasScope: false,
      policy: "public",
    });
    expect(Brick.getActionAccess(guarded)).toEqual({
      hasAuthorize: true,
      hasScope: false,
      policy: "authorized",
    });
  });

  it("reads what a plugin recorded, and keeps the policy in step with the flags", () => {
    const scoped = service.action({
      name: "scoped",
      execute: () => Effect.succeed(1),
    });
    Brick.setActionAccess(scoped, {
      hasAuthorize: true,
      hasScope: true,
      policy: "scoped",
    });
    expect(Brick.getActionAccess(scoped)).toEqual({
      hasAuthorize: true,
      hasScope: true,
      policy: "scoped",
    });
    Brick.setActionAccess(guarded, {
      hasAuthorize: false,
      hasScope: true,
      policy: "public",
    });
    expect(Brick.getActionAccess(guarded).policy).toBe("scoped");
    Brick.setActionAccess(open, {
      hasAuthorize: false,
      hasScope: false,
      policy: "scoped",
    });
    expect(Brick.getActionAccess(open).policy).toBe("public");
  });

  it("is in the architecture, with the events an action says it emits", async () => {
    Brick.setActionAccess(guarded, {
      hasAuthorize: true,
      hasScope: true,
      policy: "scoped",
    });
    const app = track(
      Brick.App({ services: [service], requestLogging: false }),
    );
    const emitting = Brick.Service("emitting");
    emitting.action({
      name: "create",
      emits: ["order.created"],
      execute: () => Effect.succeed(1),
    });
    const served = (await (await get(app, "/_brick/services")).json())
      .services[0].actions;
    expect(
      served.find((action: any) => action.name === "guarded"),
    ).toMatchObject({
      hasAuthorize: true,
      accessPolicy: "scoped",
      hasScope: true,
    });
    const schema = Brick.getGlobalRegistry()
      .exportArchitecture()
      .services.find((item) => item.name === "emitting")!;
    expect(schema.actions[0]!.emits).toEqual(["order.created"]);
  });
});

describe("isWebhook", () => {
  it("tells a webhook from an action", () => {
    const service = Brick.Service("hooks");
    const hook = service.webhook({
      name: "push",
      verify: Brick.hmacSignature({ secret: "s", header: "x-sig" }),
      input: Schema.Struct({ ok: Schema.Boolean }),
      replay: false,
      execute: () => Effect.succeed(undefined),
    });
    const action = service.action({
      name: "plain",
      execute: () => Effect.succeed(1),
    });
    expect(Brick.isWebhook(hook)).toBe(true);
    expect(Brick.isWebhook(action)).toBe(false);
  });
});
