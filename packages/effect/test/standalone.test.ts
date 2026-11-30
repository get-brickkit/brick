import { describe, expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import {
  actionOwners,
  brick,
  defineAction,
  defineService,
  defineServicePlugin,
  getActionAccess,
  getActionRoute,
  getGlobalRegistry,
  hmacSignature,
  isWebhook,
  memory,
  setActionAccess,
  defineStorage,
} from "../src";
import { get, postJson, track } from "./helpers";

const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
  Effect.runPromise(effect as Effect.Effect<A, E>);

describe("defineAction", () => {
  const getPage = defineAction({
    name: "getPage",
    method: "GET",
    input: Schema.Struct({ id: Schema.String }),
    output: Schema.Struct({
      id: Schema.String,
      owner: Schema.NullOr(Schema.String),
    }),
    errors: { PAGE_GONE: { message: "That page was removed", status: 410 } },
    execute: ({ input, ctx, error }) =>
      input.id === "gone"
        ? error.PAGE_GONE()
        : Effect.succeed({ id: input.id, owner: ctx.user?.id ?? null }),
  });

  it("runs on its own, with a bare ctx", async () => {
    expect(await run(getPage.run({ id: "p1" }))).toEqual({
      id: "p1",
      owner: null,
    });
    expect(await run(getPage.run({ id: "p1" }, { user: { id: "u" } }))).toEqual(
      {
        id: "p1",
        owner: "u",
      },
    );
    expect(
      await Effect.runPromise(Effect.flip(getPage.run({ id: "gone" }))),
    ).toMatchObject({
      code: "PAGE_GONE",
      status: 410,
    });
  });

  it("takes the service's context, identity and deps once registered, and is served", async () => {
    const pages = defineService("pages", {
      deps: { prefix: "page:" },
      identity: () => Effect.succeed({ id: "alice" }),
    });
    const owned = defineAction({
      name: "owned",
      output: Schema.String,
      execute: ({ ctx }: { ctx: any }) =>
        Effect.succeed(`${ctx.deps.prefix}${ctx.user.id}`),
    });
    pages.action(owned);
    pages.action(getPage);
    expect(owned.serviceName).toBe("pages");
    expect(await run(owned.run())).toBe("page:alice");
    const app = track(brick({ services: [pages], requestLogging: false }));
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
    expect(() => defineService("anonymous").action(limited)).toThrow(
      'limits per "actor", but the service declares no identity',
    );
    const signed = defineService("signed", {
      identity: () => Effect.succeed({ id: "u" }),
      storage: defineStorage({ driver: memory() }),
    });
    expect(() => signed.action(limited)).not.toThrow();
  });

  it("belongs to one service", () => {
    const shared = defineAction({
      name: "shared",
      execute: () => Effect.succeed(1),
    });
    defineService("one").action(shared);
    expect(() => defineService("two").action(shared)).toThrow(
      "Action 'shared' is already registered on service 'one'",
    );
  });
});

describe("action routes", () => {
  it("says where an action is served", () => {
    const service = defineService("records");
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
    expect(getActionRoute(plain)).toEqual({
      method: "POST",
      path: "/api/records/get-document",
    });
    expect(getActionRoute(custom, "/v2")).toEqual({
      method: "GET",
      path: "/v2/records/documents/:name",
    });
    expect(getActionRoute(root)).toEqual({
      method: "POST",
      path: "/api/records",
    });
  });

  it("follows a plugin's route, and false when it is switched off", () => {
    const service = defineService("pages");
    const greeting = (hello: false | object = {}) =>
      defineServicePlugin({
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
    expect(getActionRoute(api.hello)).toEqual({
      method: "GET",
      path: "/api/pages/hello",
    });
    expect(actionOwners(api.hello)).toEqual({ plugin: "greeting" });
    const off = defineService("off").use(greeting(false));
    expect(getActionRoute(off.hello)).toBe(false);
    expect(
      actionOwners(
        defineService("x").action({
          name: "a",
          execute: () => Effect.succeed(1),
        }),
      ),
    ).toEqual({});
  });
});

describe("action access", () => {
  const service = defineService("secure");
  const open = service.action({
    name: "open",
    execute: () => Effect.succeed(1),
  });
  const guarded = service.action({
    name: "guarded",
    authorize: () => Effect.succeed(true),
    execute: () => Effect.succeed(1),
  });

  it("reads the action's own authorize", () => {
    expect(getActionAccess(open)).toEqual({
      hasAuthorize: false,
      hasScope: false,
      policy: "public",
    });
    expect(getActionAccess(guarded)).toEqual({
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
    setActionAccess(scoped, {
      hasAuthorize: true,
      hasScope: true,
      policy: "scoped",
    });
    expect(getActionAccess(scoped)).toEqual({
      hasAuthorize: true,
      hasScope: true,
      policy: "scoped",
    });
    setActionAccess(guarded, {
      hasAuthorize: false,
      hasScope: true,
      policy: "public",
    });
    expect(getActionAccess(guarded).policy).toBe("scoped");
    setActionAccess(open, {
      hasAuthorize: false,
      hasScope: false,
      policy: "scoped",
    });
    expect(getActionAccess(open).policy).toBe("public");
  });

  it("is in the architecture, with the events an action says it emits", async () => {
    setActionAccess(guarded, {
      hasAuthorize: true,
      hasScope: true,
      policy: "scoped",
    });
    const app = track(brick({ services: [service], requestLogging: false }));
    const emitting = defineService("emitting");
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
    const schema = getGlobalRegistry()
      .exportArchitecture()
      .services.find((item) => item.name === "emitting")!;
    expect(schema.actions[0]!.emits).toEqual(["order.created"]);
  });
});

describe("isWebhook", () => {
  it("tells a webhook from an action", () => {
    const service = defineService("hooks");
    const hook = service.webhook({
      name: "push",
      verify: hmacSignature({ secret: "s", header: "x-sig" }),
      input: Schema.Struct({ ok: Schema.Boolean }),
      replay: false,
      execute: () => Effect.succeed(undefined),
    });
    const action = service.action({
      name: "plain",
      execute: () => Effect.succeed(1),
    });
    expect(isWebhook(hook)).toBe(true);
    expect(isWebhook(action)).toBe(false);
  });
});
