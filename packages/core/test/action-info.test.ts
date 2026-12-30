import { describe, expect, it } from "bun:test";
import { Effect, Schema } from "effect";
import * as Brick from "../src";
import { get, track } from "./helpers";
import { hmacSignature, webhook } from "../../webhooks/src";

describe("service.action", () => {
  it("refuses an action made already, whose service would not check it", () => {
    const poke = Brick.Service("one").action({
      name: "poke",
      execute: () => Effect.succeed(1),
    });
    expect(() => Brick.Service("two").action(poke)).toThrow(
      "service.action takes a config, not 'poke', which is made already",
    );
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
    const hook = webhook(service, {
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
    expect(Brick.isWebhook(hook)).toBe(true);
    expect(Brick.isWebhook(action)).toBe(false);
  });
});
