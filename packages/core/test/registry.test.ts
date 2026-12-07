import { expect, it } from "bun:test";
import { Effect } from "effect";
import {
  DuplicateNameError,
  brick,
  defineService,
  getGlobalRegistry,
  resetGlobalRegistry,
} from "../src";
import {
  defineActionElsewhere,
  defineServiceElsewhere,
} from "./fixtures/define-elsewhere";
import { get, postJson, track } from "./helpers";

const ok = () => Effect.succeed(true);

it("exports default routes before an app is created", () => {
  const service = defineService("records");
  service.action({ name: "save", execute: ok });
  const schema = getGlobalRegistry().exportArchitecture().services[0]!;
  expect(schema.actions[0]).toMatchObject({
    name: "save",
    method: "POST",
    path: "/api/records/save",
  });
});

it("serves every registered service when brick() is given none", async () => {
  const records = defineService("records");
  records.action({ name: "save", execute: () => Effect.succeed("saved") });
  const users = defineService("users");
  users.action({
    name: "me",
    method: "GET",
    execute: () => Effect.succeed("me"),
  });
  const app = track(brick({ requestLogging: false }));
  expect(app.definition.services).toEqual([records, users]);
  expect(
    await (
      await app.handle(
        new Request("http://localhost/api/records/save", { method: "POST" }),
      )
    ).text(),
  ).toBe("saved");
  expect(await (await get(app, "/api/users/me")).text()).toBe("me");
});

it("exports only an app's mounted HTTP routes", async () => {
  const service = defineService("records");
  service.action({
    name: "first",
    method: "GET",
    path: "/same",
    execute: ok,
  });
  service.action({
    name: "shadowed",
    method: "GET",
    path: "/same",
    execute: ok,
  });
  service.action({ name: "save", execute: ok });
  service.action({
    name: "health",
    method: "GET",
    path: "/_health",
    execute: ok,
  });
  service.action({
    name: "raw",
    method: "GET",
    path: "/raw",
    execute: ok,
  });
  service.tool({ name: "internal", execute: ok });
  const first = track(
    brick({
      services: [service],
      prefix: "/v2",
      requestLogging: false,
      endpoints: [{ method: "GET", path: "/v2/records/raw", handler: ok }],
    }),
  );
  const registry = getGlobalRegistry();
  const architecture = registry.exportArchitecture(first.definition);
  const actions = architecture.services[0]!.actions;
  expect(actions.find((action) => action.name === "save")).toMatchObject({
    method: "POST",
    path: "/v2/records/save",
  });
  // An explicit path is relative to its service, so it can't take `/_health`.
  expect(actions.find((action) => action.name === "health")).toMatchObject({
    method: "GET",
    path: "/v2/records/_health",
  });
  expect(actions.some((action) => action.name === "internal")).toBe(false);
  for (const name of ["shadowed", "raw"]) {
    const action = actions.find((action) => action.name === name);
    expect(action).toBeDefined();
    expect(action).not.toHaveProperty("method");
    expect(action).not.toHaveProperty("path");
  }
  const second = track(
    brick({ services: [service], prefix: "/v3", requestLogging: false }),
  );
  expect(
    registry
      .exportArchitecture(second.definition)
      .services[0]!.actions.find((action) => action.name === "save"),
  ).toMatchObject({ method: "POST", path: "/v3/records/save" });
  const served = await (await get(first, "/_brick/services")).json();
  expect(served).toEqual(JSON.parse(JSON.stringify(architecture)));
  resetGlobalRegistry();
  expect(getGlobalRegistry().exportArchitecture().services).toEqual([]);
});

it("rebuilds the served OpenAPI document and architecture when a definition changes", async () => {
  const service = defineService("records");
  service.action({ name: "save", execute: ok });
  const app = track(brick({ services: [service], requestLogging: false }));
  const paths = async () =>
    Object.keys((await (await get(app, "/openapi.json")).json()).paths);
  const names = async () =>
    (await (await get(app, "/_brick/services")).json()).services[0].actions.map(
      (action: { name: string }) => action.name,
    );
  expect(await paths()).toEqual(["/api/records/save"]);
  expect(await names()).toEqual(["save"]);
  service.action({ name: "later", execute: ok });
  expect((await paths()).sort()).toEqual([
    "/api/records/later",
    "/api/records/save",
  ]);
  expect(await names()).toEqual(["save", "later"]);
});

it("replaces a service defined again from the same file", () => {
  for (const _ of [1, 2]) defineService("orders");
  expect(getGlobalRegistry().list()).toHaveLength(1);
});

it("replaces an action defined again from the same file", async () => {
  const service = defineService("orders");
  for (const value of [1, 2])
    service.action({ name: "ship", execute: () => Effect.succeed(value) });
  expect(service.listActions()).toHaveLength(1);
  const app = track(brick({ services: [service], requestLogging: false }));
  expect(await (await postJson(app, "/api/orders/ship", {})).json()).toBe(2);
});

it("throws on a duplicate action from another file and names both sites", () => {
  const service = defineService("orders");
  service.action({ name: "ship", execute: ok });
  let message = "";
  try {
    defineActionElsewhere(service, { name: "ship", execute: ok });
  } catch (error) {
    expect(error).toBeInstanceOf(DuplicateNameError);
    message = (error as Error).message;
  }
  const [title, first, second] = message.split("\n");
  expect(title).toBe('Brick: duplicate action "ship" in service "orders"');
  expect(first).toMatch(/registry\.test\.ts:\d+$/);
  expect(second).toMatch(/define-elsewhere\.ts:\d+$/);
});

it("throws on a duplicate service name from another file", () => {
  defineService("orders");
  expect(() => defineServiceElsewhere("orders")).toThrow(
    'Brick: duplicate service "orders"',
  );
  expect(() => defineServiceElsewhere("orders")).toThrow(DuplicateNameError);
});

it("throws on two services with the same name in one app", () => {
  const first = defineService("orders");
  const second = defineService("orders");
  const create = () => brick({ services: [first, second] });
  expect(create).toThrow('Brick: duplicate service "orders" in brick()');
  expect(create).toThrow(DuplicateNameError);
});

it("starts over with resetGlobalRegistry", () => {
  defineService("orders");
  expect(getGlobalRegistry().has("orders")).toBe(true);
  resetGlobalRegistry();
  expect(getGlobalRegistry().list()).toEqual([]);
  expect(() => defineServiceElsewhere("orders")).not.toThrow();
});
