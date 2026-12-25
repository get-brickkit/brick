import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import * as Brick from "../src";
import { get, track } from "./helpers";

const quiet = { requestLogging: false } as const;
const say =
  (text: string): Brick.EndpointDefinition["handler"] =>
  ({ params }) =>
    Effect.succeed({ text, params });
const everything = (method: Brick.EndpointMethod = "GET", path = "/*") => ({
  method,
  path,
  handler: say("everything"),
});
const send = (app: Brick.App, method: string, path: string) =>
  app.fetch(new Request(`http://localhost${path}`, { method }));

describe("an endpoint on every path", () => {
  for (const path of ["/*", "*"])
    it(`takes what no other route does, on ${path}`, async () => {
      const app = track(
        Brick.App({
          ...quiet,
          services: [],
          endpoints: [
            everything("GET", path),
            { method: "GET", path: "/p/:id", handler: say("page") },
          ],
        }),
      );
      for (const [url, rest] of [
        ["/", ""],
        ["/x/y", "x/y"],
      ])
        expect(await (await get(app, url!)).json()).toEqual({
          text: "everything",
          params: { "*": rest },
        });
      expect(await (await get(app, "/p/1")).json()).toEqual({
        text: "page",
        params: { id: "1" },
      });
      expect(await (await get(app, "/_health")).json()).toMatchObject({
        status: "ok",
      });
      for (const own of ["/_brick/services", "/openapi.json"])
        expect(await (await get(app, own)).json()).not.toHaveProperty("text");
    });

  it("leaves Brick's 404 to other methods and to /_brick", async () => {
    const plain = track(Brick.App({ ...quiet, services: [] }));
    const app = track(
      Brick.App({ ...quiet, services: [], endpoints: [everything()] }),
    );
    for (const [method, path] of [
      ["POST", "/x"],
      ["HEAD", "/x"],
      ["PROPFIND", "/x"],
      ["DELETE", "/"],
      ["GET", "/_brick/nothing"],
      ["POST", "/_brick/nothing"],
    ] as const) {
      const [before, after] = await Promise.all([
        send(plain, method, path),
        send(app, method, path),
      ]);
      expect(after.status).toBe(404);
      expect([...after.headers]).toEqual([...before.headers]);
      expect(await after.text()).toBe(await before.text());
    }
  });

  it("can be added later, one method at a time", async () => {
    const app = track(Brick.App({ ...quiet, services: [] }));
    expect((await get(app, "/x")).status).toBe(404);
    app.endpoint(everything());
    expect((await get(app, "/x")).status).toBe(200);
    expect((await send(app, "POST", "/x")).status).toBe(404);
    app.endpoint(everything("POST"));
    expect((await send(app, "POST", "/x")).status).toBe(200);
    expect((await send(app, "PUT", "/x")).status).toBe(404);
  });

  it("is one route, however it is spelled", () => {
    const refusal = "are one route";
    expect(() =>
      Brick.App({
        ...quiet,
        services: [],
        endpoints: [everything("GET", "*"), everything("GET", "/*")],
      }),
    ).toThrow(refusal);
    const app = track(
      Brick.App({ ...quiet, services: [], endpoints: [everything()] }),
    );
    expect(() => app.endpoint(everything("GET", "*"))).toThrow(refusal);
    app.endpoint(everything("POST", "*"));
  });

  it("changes no answer that another route gives, for random routes", async () => {
    // A fixed seed, so a failure can be run again.
    let seed = 20261225;
    const pick = <T>(items: readonly T[]): T => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return items[Math.floor((seed / 2147483648) * items.length)]!;
    };
    const path = (parts: readonly string[], ends: readonly string[]) =>
      `/${[...Array.from({ length: pick([0, 1, 2, 3]) }, () => pick(parts)), pick(ends)].join("/")}`;
    let own = 0;
    let caught = 0;
    for (let round = 0; round < 60; round++) {
      const service = Brick.Service(`random${round}`);
      for (const [index, route] of [
        "/a",
        "/:id",
        "/a/:id",
        "/:id/b",
        "/a/*",
      ].entries())
        if (pick([true, false]))
          service.action({
            name: `act${index}`,
            method: "GET",
            path: route,
            execute: () => Effect.succeed({ text: route }),
          });
      const routes = new Map<string, Brick.EndpointDefinition>();
      for (let n = 0; n < 12; n++) {
        const method = pick(["GET", "GET", "POST"] as const);
        const route = path(
          ["a", "b", "api", "_brick", ":x", "a-:x"],
          ["a", "b", ":x", "c.js", "*", ":y?"],
        );
        if (route === "/*") continue;
        const text = `${method} ${route}`;
        routes.set(text.replace(/:\w+/g, ":"), {
          method,
          path: route,
          handler: say(text),
        });
      }
      const make = (extra: Brick.EndpointDefinition[]) =>
        track(
          Brick.App({
            ...quiet,
            services: [service],
            endpoints: [...routes.values(), ...extra],
          }),
        );
      let before: Brick.App;
      try {
        before = make([]);
        await get(before, "/");
      } catch {
        // Two of the random routes are one route to the router.
        continue;
      }
      const after = make([everything()]);
      for (let n = 0; n < 60; n++) {
        const url = path(
          ["a", "b", "api", "A", "%61", "", `random${round}`],
          ["a", "b", "c.js", "a-1", "", "x".repeat(101), "a?q=1", "%2e%2e"],
        );
        const method = pick(["GET", "GET", "POST"]);
        const [was, is] = [
          await send(before, method, url),
          await send(after, method, url),
        ];
        const [old, now] = [await was.text(), await is.text()];
        if (was.status === 404 && method === "GET") {
          caught++;
          expect([url, JSON.parse(now).text]).toEqual([url, "everything"]);
        } else {
          own++;
          expect([method, url, is.status, now]).toEqual([
            method,
            url,
            was.status,
            old,
          ]);
        }
      }
    }
    expect(Math.min(own, caught)).toBeGreaterThan(300);
  });
});
